import { decodeDeviceBase64, openDevicePayload, type SealedPayload } from './deviceKeys';

// 첫 요청 때 추가 스크립트를 받지 않도록 키 생성과 필드 복호화를 한 번에 불러옵니다.
export { createSessionKey } from './deviceKeys';

type Fields = { path: string; fields: Record<string, string> };
const PAGE_BATCH_SIZE = 400;
const captureMagic = 'hca-x25519-v1!!!';

// 기존 필드는 salt 16바이트, 공개키로 저장한 결제는 식별자와 X25519 임시 공개키를 사용합니다.
export function fieldPrefixLength(bytes: Uint8Array): 16 | 48 {
  for (let i = 0; i < captureMagic.length; i++) {
    if (bytes[i] !== captureMagic.charCodeAt(i)) return 16;
  }
  return 48;
}

export function validDeviceFieldName(name: unknown): name is string {
  return typeof name === 'string' && /^[a-zA-Z][a-zA-Z0-9_]*$/.test(name);
}

/** 두 응답 형식 모두 파생키와 salt를 제외한 동일한 IV·암호문·태그를 사용합니다. */
export function createDeviceFieldOpener(householdId: string, device: { keyId: string; key: CryptoKey }) {
  if (!householdId.trim() || /[\/\0]/.test(householdId) || householdId === '.' || householdId === '..'
    || !/^[0-9a-f]{64}$/.test(device.keyId) || device.key.type !== 'private' || device.key.extractable) throw new Error();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  return async (path: string, name: string, raw: Uint8Array<ArrayBuffer>, cipher: Uint8Array<ArrayBuffer>) => {
    let key: CryptoKey;
    try {
      if (raw.length !== 32 || cipher.length <= 28) throw new Error();
      key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
    } finally {
      raw.fill(0);
    }
    const additionalData = encoder.encode(JSON.stringify(['household-field-v1', householdId, path, name]));
    const clear = new Uint8Array(await crypto.subtle.decrypt({
      name: 'AES-GCM', iv: cipher.subarray(0, 12), additionalData,
    }, key, cipher.subarray(12)));
    try {
      return JSON.parse(decoder.decode(clear)) as unknown;
    } finally {
      clear.fill(0);
    }
  };
}

// WebKit에서 짧은 묶음마다 WebCrypto 완료를 기다리는 비용을 줄이고 입력·그리기 시간을 줍니다.
export async function openDeviceRows<T, U>(rows: T[], open: (row: T, index: number) => Promise<U>): Promise<U[]> {
  if (rows.length <= PAGE_BATCH_SIZE) return Promise.all(rows.map(open));
  const opened: U[] = [];
  for (let i = 0; i < rows.length; i += PAGE_BATCH_SIZE) {
    if (i > 0) await new Promise<void>(resolve => setTimeout(resolve, 0));
    const batch = rows.slice(i, i + PAGE_BATCH_SIZE);
    opened.push(...await Promise.all(batch.map((row, j) => open(row, i + j))));
  }
  return opened;
}

function prepare(householdId: string, { path, fields }: Fields) {
  const parts = path.split('/');
  const scoped = (parts.length === 4 || parts.length === 6)
    && parts[0] === 'households' && parts[1] === householdId;
  const legacy = parts.length === 2 && ['recurring_expenses', 'dividend_events', 'dividend_snapshots'].includes(parts[0]);
  if ((!scoped && !legacy) || parts.some(part => !part.trim() || part === '.' || part === '..' || part.includes('\0'))
    || !fields || typeof fields !== 'object' || Array.isArray(fields)) throw new Error();
  const entries = Object.entries(fields);
  if (!entries.length || entries.length > 128) throw new Error();
  const encrypted = entries.map(([name, value]) => {
    if (!validDeviceFieldName(name)) throw new Error();
    const bytes = decodeDeviceBase64(value);
    const prefix = fieldPrefixLength(bytes);
    if (bytes.length <= prefix + 28) throw new Error();
    return { name, bytes, prefix };
  });
  return { path, encrypted };
}

export async function openDeviceFields(
  householdId: string,
  device: { keyId: string; key: CryptoKey },
  items: Fields[],
  keys: SealedPayload | ((salts: Fields[]) => Promise<SealedPayload | undefined>),
): Promise<{ items: Record<string, unknown>[] }> {
  try {
    const openField = createDeviceFieldOpener(householdId, device);
    if (!Array.isArray(items) || (typeof keys === 'function' ? !items.length || items.length > 100 : items.length > 1000)) throw new Error();
    // 일반 조회는 서버에 보낼 salt를 먼저 검증합니다. 동봉 키 페이지는 다음 조회를 막지 않도록
    // 암호문 변환도 아래 복호화 묶음 단위로 진행합니다.
    let prepared: ReturnType<typeof prepare>[] | undefined;
    let sealed: SealedPayload | undefined;
    if (typeof keys === 'function') {
      prepared = items.map(item => prepare(householdId, item));
      sealed = await keys(prepared.map(({ path, encrypted }) => ({
        path, fields: Object.fromEntries(encrypted.map(({ name, bytes, prefix }) =>
          [name, btoa(String.fromCharCode(...Array.from(bytes.subarray(0, prefix))))])),
      })));
    } else {
      sealed = keys;
    }
    if (sealed?.version !== 1 || sealed.keyId !== device.keyId) throw new Error();
    const maps = await openDevicePayload(device.key, householdId, 'field-keys', sealed);
    if (!Array.isArray(maps) || maps.length !== items.length) throw new Error();

    const open = async ({ path, encrypted }: ReturnType<typeof prepare>, index: number) => {
      const map = maps[index];
      if (!map || typeof map !== 'object' || Array.isArray(map) || Object.keys(map).length !== encrypted.length) {
        throw new Error();
      }
      const values: Record<string, unknown> = {};
      for (const { name, bytes, prefix } of encrypted) {
        if (!Object.prototype.hasOwnProperty.call(map, name)) throw new Error();
        values[name] = await openField(path, name, decodeDeviceBase64(map[name]), bytes.subarray(prefix));
      }
      return values;
    };
    if (prepared) return { items: await Promise.all(prepared.map(open)) };
    return { items: await openDeviceRows(items, async (item, index) => open(prepare(householdId, item), index)) };
  } catch (error) {
    // 권한·세션 복구에는 분류 코드만 사용합니다.
    const code = (error as { code?: unknown })?.code;
    const auth = ['FORBIDDEN', 'HOUSEHOLD_FORBIDDEN', 'functions/permission-denied', 'AUTH_REQUIRED', 'functions/unauthenticated'];
    throw Object.assign(new Error('DEVICE_FIELDS_INVALID'), typeof code === 'string' && auth.includes(code) ? { code } : {});
  }
}
