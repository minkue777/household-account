import { getClientSessionMarker, getClientSessionScope, isClientSessionWriteBlocked } from '@/composition/clientSessionScope';
import { validDeviceFieldName } from './deviceFields';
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

function base64url(value: string, length: number) {
  if (typeof value !== 'string' || value.length !== length || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error();
  return decodeDeviceBase64(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - length % 4) % 4));
}

// 읽기용 HKDF는 내보낼 수 없습니다. 다른 기기 초대를 위한 사본은 기기별 보호 키로
// 감싼 채 같은 레코드에 보관합니다. 옮기는 순간에만 WebCrypto 내부에 임시 키가 생깁니다.
async function importWrappedKey(
  scope: RecoveryScope, bytes: Uint8Array<ArrayBuffer>, wrappingKey: CryptoKey, algorithm: RsaOaepParams | AesGcmParams,
) {
  const session = getClientSessionMarker();
  const id = storageId(scope);
  const carrier = await crypto.subtle.unwrapKey('raw', bytes, wrappingKey, algorithm, 'AES-GCM', true, ['wrapKey']);
  if ((carrier.algorithm as AesKeyAlgorithm).length !== 256) throw new Error();
  const protector = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['wrapKey', 'unwrapKey']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const local = { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(id) };
  const wrapped = await crypto.subtle.wrapKey('raw', carrier, protector, local);
  const key = await crypto.subtle.unwrapKey('raw', wrapped, protector, local, 'HKDF', false, ['deriveKey']);
  if (session !== getClientSessionMarker()) throw new Error();
  owners.set(key, { id, householdId: scope.householdId, session, transfer: { protector, iv, wrapped } });
  return key;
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
  scope: RecoveryScope, device: { key: CryptoKey; keyId: string }, wrapped: string, code?: string,
) {
  const { householdId, principalUid, memberId } = scope;
  const label = code ? pairingLabel(householdId, principalUid, memberId, device.keyId, code) :
    new TextEncoder().encode(JSON.stringify(['household-enroll-v1', householdId, principalUid, memberId, device.keyId]));
  try {
    return await importWrappedKey(scope, decodeDeviceBase64(wrapped), device.key, { name: 'RSA-OAEP', label });
  } catch {
    throw new Error('DEVICE_ENROLL_INVALID');
  }
}

/** 봉투만 검증합니다. 기존 가구 문서를 실제로 열어 본 뒤에만 저장합니다. */
export async function importRecoveryKey(scope: RecoveryScope, envelope: string, code: string): Promise<CryptoKey> {
  try {
    const session = getClientSessionMarker();
    const { projectId, householdId } = scope;
    if (typeof envelope !== 'string' || !envelope.startsWith('gk1.')) throw new Error();
    const bytes = base64url(envelope.slice(4), 80);
    const additionalData = new TextEncoder().encode(JSON.stringify(['household-recovery-v1', projectId, householdId]));
    const raw = base64url(code, 43);
    let wrappingKey: CryptoKey;
    try {
      wrappingKey = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['unwrapKey']);
    } finally {
      raw.fill(0);
    }
    if (session !== getClientSessionMarker()) throw new Error();
    return await importWrappedKey(scope, bytes.subarray(12), wrappingKey, {
      name: 'AES-GCM', iv: bytes.subarray(0, 12), additionalData,
    });
  } catch {
    throw new Error('RECOVERY_KEY_INVALID');
  }
}

// 서버의 웹 조회 범위만 허용합니다. 최상위 구형 문서의 소속은 스냅샷에서도 검사합니다.
const collections = new Set([
  'ledgerTransactions', 'recurringPlans', 'localCurrencyBalances', 'categories', 'categorySettings',
  'merchantRules', 'assets', 'assetSnapshots', 'dividendEvents', 'dividendAnnualViews',
]);

function readablePath(path: string, householdId: string) {
  const parts = path.split('/');
  if (!parts.every(validSegment)) return false;
  if (parts.length === 2) return ['recurring_expenses', 'dividend_events', 'dividend_snapshots'].includes(parts[0]);
  if (parts[0] !== 'households' || parts[1] !== householdId) return false;
  if (parts.length === 4) return collections.has(parts[2]) || (parts[2] === 'categoryCatalog' && parts[3] === 'current');
  return parts.length === 6 && parts[2] === 'assets' && ['positions', 'positionHistory'].includes(parts[4]);
}

// 일반 문서와 압축 원장 모두 같은 필드 원문을 사용합니다. 압축 원장은 base64로 다시 변환하지 않습니다.
export function createLocalFieldOpener(key: CryptoKey, householdId: string) {
  const owner = owners.get(key);
  if (!owner || owner.householdId !== householdId || owner.session !== getClientSessionMarker()) throw new Error();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  return async (path: string, name: string, salt: Uint8Array<ArrayBuffer>, cipher: Uint8Array<ArrayBuffer>) => {
    if (salt.length !== 16 || cipher.length <= 28 || owner.session !== getClientSessionMarker()
      || !readablePath(path, householdId) || !validDeviceFieldName(name) || name in Object.prototype
      || ['prototype', 'privateFieldsV1', 'privateHouseholdIdV1', 'householdId'].includes(name)) throw new Error();
    const additionalData = encoder.encode(JSON.stringify(['household-field-v1', householdId, path, name]));
    const fieldKey = await crypto.subtle.deriveKey({
      name: 'HKDF', hash: 'SHA-256', salt, info: additionalData,
    }, key, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
    const clear = new Uint8Array(await crypto.subtle.decrypt({
      name: 'AES-GCM', iv: cipher.subarray(0, 12), additionalData,
    }, fieldKey, cipher.subarray(12)));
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
// 같은 화면에서 세션을 다시 만들더라도 방금 발급받은 키를 이전 실행의 증거로 쓰지 않습니다.
const savedThisPage = new Set<string>();
export function savedDuringCurrentPage(scope: RecoveryScope) {
  return savedThisPage.has(storageId(scope));
}

async function accessKey(scope: RecoveryScope, action: 'read' | 'save' | 'remove', key?: CryptoKey, current?: () => boolean) {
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
        const request = action === 'save' ? store.add(value, id) : action === 'remove' ? store.delete(id) : store.get(id);
        request.onsuccess = () => {
          try {
            if (active()) return;
          } catch { /* 세션 확인 실패 시에도 취소합니다. */ }
          tx.abort();
        };
        tx.onabort = tx.onerror = () => reject();
        tx.oncomplete = () => {
          if (action === 'save') savedThisPage.add(id);
          resolve(action === 'read' ? request.result : undefined);
        };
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

export async function removeRecoveryKey(scope: RecoveryScope): Promise<void> {
  await accessKey(scope, 'remove');
}
