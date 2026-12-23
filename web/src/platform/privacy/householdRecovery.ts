import { getClientSessionMarker, getClientSessionScope, isClientSessionWriteBlocked } from '@/composition/clientSessionScope';
import { validDeviceFieldName } from './deviceFields';
import { createHouseholdFieldDecryptor } from './deviceInbox';
import { decodeDeviceBase64 } from './deviceKeys';

export type RecoveryScope = { projectId: string; householdId: string; principalUid: string; memberId: string };
type Item = { path: string; fields: Record<string, string> };

// IndexedDB에서는 같은 사용자도 다시 로그인하면 키를 새로 읽어야 합니다.
type Transfer = { protector: CryptoKey; iv: Uint8Array<ArrayBuffer>; wrapped: ArrayBuffer };
type StoredKey = { key: CryptoKey; transfer: Transfer };
const owners = new WeakMap<CryptoKey, { id: string; householdId: string; session: object; transfer?: Transfer }>();

function validSegment(part: string) {
  return typeof part === 'string' && part.trim() && part !== '.' && part !== '..' && !/[\/\0]/.test(part);
}

function storageId({ projectId, householdId, principalUid, memberId }: RecoveryScope) {
  const parts = [projectId, householdId, principalUid, memberId];
  if (!parts.every(validSegment)) throw new Error();
  return JSON.stringify(parts);
}

function pairingLabel(householdId: string, uid: string, memberId: string, keyId: string, code: string) {
  return new TextEncoder().encode(JSON.stringify(['household-pair-v1', householdId, uid, memberId, keyId, code]));
}

export function canInviteDevice(key: CryptoKey) {
  const owner = owners.get(key);
  return !!owner?.transfer && owner.session === getClientSessionMarker();
}

export async function wrapForInvitedDevice(
  key: CryptoKey, scope: RecoveryScope, code: string,
  target: { devicePublicKey: string; keyId: string; principalUid: string; memberId: string },
) {
  const owner = owners.get(key);
  if (!owner?.transfer || owner.id !== storageId(scope) || owner.session !== getClientSessionMarker()) throw new Error();
  const { protector, iv, wrapped } = owner.transfer;
  const spki = decodeDeviceBase64(target.devicePublicKey);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', spki));
  if (Array.from(hash, b => b.toString(16).padStart(2, '0')).join('') !== target.keyId) throw new Error();
  const receiver = await crypto.subtle.importKey('spki', spki,
    { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['wrapKey']);
  if ((receiver.algorithm as RsaHashedKeyAlgorithm).modulusLength !== 3072) throw new Error();
  const label = pairingLabel(scope.householdId, target.principalUid, target.memberId, target.keyId, code);
  const carrier = await crypto.subtle.unwrapKey('raw', wrapped, protector,
    { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(owner.id) }, 'AES-GCM', true, ['wrapKey']);
  const sealed = await crypto.subtle.wrapKey('raw', carrier, receiver, { name: 'RSA-OAEP', label });
  if (owner.session !== getClientSessionMarker()) throw new Error();
  return btoa(String.fromCharCode(...Array.from(new Uint8Array(sealed))));
}

export async function unwrapEnrollmentKey(
  scope: RecoveryScope, device: { key: CryptoKey; keyId: string }, envelope: string, code?: string,
) {
  const { householdId, principalUid, memberId } = scope;
  const label = code ? pairingLabel(householdId, principalUid, memberId, device.keyId, code) :
    new TextEncoder().encode(JSON.stringify(['household-enroll-v1', householdId, principalUid, memberId, device.keyId]));
  try {
    const session = getClientSessionMarker();
    const id = storageId(scope);
    // 읽기용 HKDF는 내보낼 수 없으며 초대를 위한 사본도 기기별 보호 키로 감싸 보관합니다.
    const carrier = await crypto.subtle.unwrapKey('raw', decodeDeviceBase64(envelope), device.key,
      { name: 'RSA-OAEP', label }, 'AES-GCM', true, ['wrapKey']);
    if ((carrier.algorithm as AesKeyAlgorithm).length !== 256) throw new Error();
    const protector = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['wrapKey', 'unwrapKey']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const local = { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(id) };
    const wrapped = await crypto.subtle.wrapKey('raw', carrier, protector, local);
    const key = await crypto.subtle.unwrapKey('raw', wrapped, protector, local, 'HKDF', false, ['deriveKey']);
    if (session !== getClientSessionMarker()) throw new Error();
    owners.set(key, { id, householdId, session, transfer: { protector, iv, wrapped } });
    return key;
  } catch {
    throw new Error('DEVICE_ENROLL_INVALID');
  }
}

// 서버의 웹 조회 범위만 허용합니다. 최상위 구형 문서의 소속은 스냅샷에서도 검사합니다.
const collections = new Set([
  'ledgerTransactions', 'recurringPlans', 'categories', 'categorySettings',
  'merchantRules', 'assets', 'assetSnapshots', 'dividendEvents', 'dividendAnnualViews',
]);

function readablePath(path: string, householdId: string) {
  const parts = path.split('/');
  if (!parts.every(validSegment)) return false;
  if (parts.length === 2) return ['recurring_expenses', 'dividend_events', 'dividend_snapshots'].includes(parts[0]);
  if (parts[0] !== 'households' || parts[1] !== householdId) return false;
  if (parts.length === 4 && parts[2] === 'localCurrencyBalances') {
    const scope = getClientSessionScope();
    return scope?.accessMode === 'member' && scope.householdId === householdId && parts[3] === 'android-' + scope.memberId;
  }
  if (parts.length === 4) return collections.has(parts[2]) || (parts[2] === 'categoryCatalog' && parts[3] === 'current');
  return parts.length === 6 && parts[2] === 'assets' && ['positions', 'positionHistory'].includes(parts[4]);
}

// 일반 문서와 압축 원장 모두 같은 필드 원문을 사용합니다. 압축 원장은 base64로 다시 변환하지 않습니다.
export function createLocalFieldOpener(key: CryptoKey, householdId: string) {
  const owner = owners.get(key);
  if (!owner || owner.householdId !== householdId || owner.session !== getClientSessionMarker()) throw new Error();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const decrypt = createHouseholdFieldDecryptor(key, householdId);
  return async (path: string, name: string, prefix: Uint8Array<ArrayBuffer>, cipher: Uint8Array<ArrayBuffer>) => {
    if (cipher.length <= 28 || owner.session !== getClientSessionMarker()
      || !readablePath(path, householdId) || !validDeviceFieldName(name) || name in Object.prototype
      || ['prototype', 'privateFieldsV1', 'privateHouseholdIdV1', 'householdId'].includes(name)) throw new Error();
    const additionalData = encoder.encode(JSON.stringify(['household-field-v1', householdId, path, name]));
    const clear = await decrypt(additionalData, prefix, cipher);
    try {
      if (owner.session !== getClientSessionMarker()) throw new Error();
      return JSON.parse(decoder.decode(clear)) as unknown;
    } catch {
      throw new Error('DEVICE_FIELDS_INVALID');
    } finally {
      clear.fill(0);
    }
  };
}

export async function openLocalFields(key: CryptoKey, householdId: string, items: Item[]): Promise<{ items: Record<string, unknown>[] }> {
  try {
    if (!Array.isArray(items) || !items.length || items.length > 100 || Object.keys(items).length !== items.length) throw new Error();
    const session = getClientSessionMarker();
    const openField = createLocalFieldOpener(key, householdId);
    const encoder = new TextEncoder();
    let size = 0;
    const rows = items.map(item => {
      const { path, fields } = item;
      if (Object.keys(item).length !== 2 || !readablePath(path, householdId)
        || !fields || typeof fields !== 'object' || Array.isArray(fields)) throw new Error();
      const entries = Object.entries(fields);
      if (!entries.length || entries.length > 128) throw new Error();
      size += encoder.encode(JSON.stringify(item)).length;
      if (size > 8_000_000) throw new Error();
      return { path, entries };
    });
    const opened = await Promise.all(rows.map(async ({ path, entries }) => {
      const values: Record<string, unknown> = {};
      for (const [name, value] of entries) {
        const bytes = decodeDeviceBase64(value);
        values[name] = await openField(path, name, bytes.subarray(0, 16), bytes.subarray(16));
      }
      return values;
    }));
    if (session !== getClientSessionMarker()) throw new Error();
    return { items: opened };
  } catch {
    throw new Error('DEVICE_FIELDS_INVALID');
  }
}

const STORE = 'keys';
async function accessKey(scope: RecoveryScope, action: 'read' | 'save', key?: CryptoKey, current?: () => boolean) {
  try {
    const id = storageId(scope);
    const session = getClientSessionScope();
    if (!session || session.accessMode !== 'member' || session.householdId !== scope.householdId
      || session.principalUid !== scope.principalUid || session.memberId !== scope.memberId) throw new Error();
    const owner = key && owners.get(key);
    if (action === 'save' && (!current || owner?.id !== id || owner.session !== session)) throw new Error();
    const active = () => getClientSessionScope() === session && !isClientSessionWriteBlocked(session) && (!current || current());
    if (!active()) throw new Error();
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('household-recovery', 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE);
      request.onerror = () => reject();
      request.onblocked = () => {
        request.onsuccess = () => request.result.close();
        reject();
      };
      request.onsuccess = () => resolve(request.result);
    });
    try {
      if (!active()) throw new Error();
      const record = await new Promise<CryptoKey | StoredKey | undefined>((resolve, reject) => {
        const tx = db.transaction(STORE, action === 'read' ? 'readonly' : 'readwrite');
        const store = tx.objectStore(STORE);
        // 다른 탭이 먼저 저장한 경우에도 기존 키를 덮어쓰지 않습니다.
        const value = owner?.transfer ? { key, transfer: owner.transfer } : key;
        const request = action === 'save' ? store.add(value, id) : store.get(id);
        request.onsuccess = () => {
          try {
            if (active()) return;
          } catch { /* 세션 확인 실패 시에도 취소합니다. */ }
          tx.abort();
        };
        tx.onabort = tx.onerror = () => reject();
        tx.oncomplete = () => resolve(action === 'read' ? request.result : undefined);
      });
      if (!active()) throw new Error();
      if (record !== undefined) {
        const stored = record instanceof CryptoKey ? record : record.key;
        const transfer = record instanceof CryptoKey ? undefined : record.transfer;
        if (!(stored instanceof CryptoKey) || stored.type !== 'secret' || stored.algorithm.name !== 'HKDF'
          || stored.extractable || stored.usages.length !== 1 || stored.usages[0] !== 'deriveKey') throw new Error();
        owners.set(stored, { id, householdId: session.householdId, session, transfer });
        return stored;
      }
    } finally {
      db.close();
    }
  } catch {
    throw new Error('RECOVERY_STORAGE_UNAVAILABLE');
  }
}

export async function saveRecoveryKey(scope: RecoveryScope, key: CryptoKey, current: () => boolean): Promise<void> {
  await accessKey(scope, 'save', key, current);
}

export async function readRecoveryKey(scope: RecoveryScope): Promise<CryptoKey | undefined> {
  return accessKey(scope, 'read');
}
