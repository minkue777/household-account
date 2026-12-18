import { calculateDeviceAssetDaily, type DeviceAssetDaily } from '@/platform/reporting/deviceAssetDaily';
import { openDevicePayload, type SealedPayload } from './deviceKeys';

export interface VaultScope {
  householdId: string;
  principalUid: string;
  memberId: string;
  keyId: string;
}

interface Closing {
  localDate: string;
  sealed: SealedPayload;
}

function vaultId(scope: VaultScope): string[] {
  const id = [scope.householdId, scope.principalUid, scope.memberId, scope.keyId];
  if (id.some(part => typeof part !== 'string' || !part.trim()) || !/^[a-f0-9]{64}$/.test(scope.keyId)) {
    throw new Error('DEVICE_VAULT_SCOPE_INVALID');
  }
  return id;
}

function checkPrivateKey(key: CryptoKey) {
  const algorithm = key?.algorithm as RsaHashedKeyAlgorithm;
  if (!(key instanceof CryptoKey) || key.type !== 'private' || key.extractable || algorithm.name !== 'RSA-OAEP'
    || algorithm.hash.name !== 'SHA-256' || algorithm.modulusLength !== 3072 || !key.usages.includes('unwrapKey')) {
    throw new Error('DEVICE_VAULT_KEY_INVALID');
  }
}

async function transaction<T>(
  store: 'keys' | 'closings', mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('household-device-vault', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('keys');
      request.result.createObjectStore('closings');
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(store, mode);
      tx.onabort = () => reject(tx.error ?? new Error('DEVICE_VAULT_ABORTED'));
      const request = run(tx.objectStore(store));
      tx.oncomplete = () => resolve(request.result);
    });
  } finally {
    db.close();
  }
}

export async function readDeviceKey(scope: VaultScope): Promise<CryptoKey | undefined> {
  const id = vaultId(scope);
  const key = await transaction('keys', 'readonly', store => store.get(id));
  if (key !== undefined) checkPrivateKey(key);
  return key;
}

export async function saveDeviceKey(scope: VaultScope, key: CryptoKey): Promise<void> {
  checkPrivateKey(key);
  const id = vaultId(scope);
  await transaction('keys', 'readwrite', store => store.put(key, id));
}

export async function syncDeviceDaily(
  scope: VaultScope, key: CryptoKey, fetchPage: (after: string) => Promise<Closing[]>,
): Promise<DeviceAssetDaily | undefined> {
  checkPrivateKey(key);
  const id = vaultId(scope);
  const range = IDBKeyRange.bound([...id, ''], [...id, '\uffff']);
  const latest = await transaction('closings', 'readonly', store => store.openCursor(range, 'prev'));
  let summary: DeviceAssetDaily | undefined;

  async function apply(localDate: string, sealed: SealedPayload) {
    if (sealed?.keyId !== scope.keyId || typeof localDate !== 'string' || localDate <= (summary?.localDate ?? '')) {
      throw new Error('DEVICE_ASSET_CLOSING_INVALID');
    }
    const input = await openDevicePayload(key, scope.householdId, `asset-closing:${localDate}`, sealed);
    summary = calculateDeviceAssetDaily(input, localDate, summary);
  }

  // 마감마다 과거 명의·유형도 들어 있으므로 마지막 하루만 복원하고 이후 날짜를 순서대로 처리합니다.
  if (latest) await apply((latest.key as string[])[id.length], latest.value);
  while (true) {
    const page = await fetchPage(summary?.localDate ?? '');
    for (const { localDate, sealed } of page) await apply(localDate, sealed);
    if (page.length) {
      // 검증한 페이지 단위로 완료합니다. 기기에는 금융 내역 대신 원래의 암호문만 남깁니다.
      await transaction('closings', 'readwrite', store => {
        const writes = page.map(({ localDate, sealed }) => {
          const { version, keyId, wrappedKey, iv, ciphertext } = sealed;
          return store.put({ version, keyId, wrappedKey, iv, ciphertext }, [...id, localDate]);
        });
        return writes[writes.length - 1];
      });
    }
    if (page.length < 10) return summary;
  }
}
