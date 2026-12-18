import type { ClientSessionScope } from '@/composition/clientSessionScope';
import { checkDeviceSession } from '@/platform/functions-api/devicePrivacy';
import { calculateDeviceAssetDaily, type DeviceAssetDaily } from '@/platform/reporting/deviceAssetDaily';
import { openDevicePayload, type SealedPayload } from './deviceKeys';

interface Closing {
  localDate: string;
  sealed: SealedPayload;
}

function progressDate(id: string) {
  try {
    const date = localStorage.getItem(id);
    if (date && /^\d{4}-\d{2}-\d{2}$/.test(date) && new Date(date).toISOString().slice(0, 10) === date) return date;
  } catch { /* 저장소가 차단되거나 진행일이 손상되면 서버의 첫 마감부터 확인합니다. */ }
  return '';
}

function previousDay(date: string) {
  return new Date(Date.parse(date) - 86400000).toISOString().slice(0, 10);
}

export async function syncDeviceDaily(
  scope: ClientSessionScope, device: { key: CryptoKey; keyId: string }, fetchPage: (after: string) => Promise<Closing[]>,
): Promise<DeviceAssetDaily | undefined> {
  checkDeviceSession(scope);
  const { key, keyId } = device;
  const algorithm = key?.algorithm as RsaHashedKeyAlgorithm;
  if (key?.type !== 'private' || key.extractable || algorithm.name !== 'RSA-OAEP' || algorithm.hash.name !== 'SHA-256'
    || algorithm.modulusLength !== 3072 || !key.usages.includes('unwrapKey') || !/^[a-f0-9]{64}$/.test(keyId)) {
    throw new Error('DEVICE_VAULT_KEY_INVALID');
  }
  const id = 'household-device-progress:' + JSON.stringify([scope.householdId, scope.principalUid, scope.memberId]);
  // 마지막으로 처리한 날도 새 세션 키로 다시 받아 이전 명의와 유형을 복원합니다.
  let checkpoint = progressDate(id);
  let after = checkpoint ? previousDay(checkpoint) : '';
  let summary: DeviceAssetDaily | undefined;
  let continuous = true;
  while (true) {
    const page = await fetchPage(after);
    checkDeviceSession(scope);
    if (!Array.isArray(page) || page.length > 10) throw new Error('DEVICE_ASSET_CLOSING_INVALID');
    if (checkpoint && !summary && page[0]?.localDate !== checkpoint) {
      // 서버에 없는 진행일로 마감을 건너뛰지 않습니다.
      checkpoint = '';
      after = '';
      continue;
    }
    for (const { localDate, sealed } of page) {
      if (sealed?.keyId !== keyId || typeof localDate !== 'string' || localDate <= after) {
        throw new Error('DEVICE_ASSET_CLOSING_INVALID');
      }
      const input = await openDevicePayload(key, scope.householdId, 'asset-closing:' + localDate, sealed);
      checkDeviceSession(scope);
      summary = calculateDeviceAssetDaily(input, localDate, summary);
      // 지연된 마감은 다음 방문에 다시 조회하되 이후 날짜의 계산은 계속합니다.
      if (after && previousDay(localDate) !== after) continuous = false;
      after = localDate;
    }
    if (page.length && continuous && after !== checkpoint) {
      // 검증을 끝낸 페이지의 날짜만 보관합니다. 저장에 실패해도 원본은 서버에 남습니다.
      try { localStorage.setItem(id, after); } catch { /* 다음 방문 시 재계산합니다. */ }
    }
    if (page.length < 10) return summary;
  }
}
