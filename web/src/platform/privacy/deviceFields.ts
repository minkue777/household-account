import { decodeDeviceBase64, openDevicePayload, type SealedPayload } from './deviceKeys';

// 첫 요청 때 추가 스크립트를 받지 않도록 키 생성과 필드 복호화를 한 번에 불러옵니다.
export { createSessionKey } from './deviceKeys';

type Fields = { path: string; fields: Record<string, string> };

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
    if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(name)) throw new Error();
    // privateFieldsV1 = salt(16) + IV(12) + 암호문 + 인증 태그(16)
    const bytes = decodeDeviceBase64(value);
    if (bytes.length <= 44) throw new Error();
    return { name, bytes };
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
    if (!householdId.trim() || /[\/\0]/.test(householdId) || householdId === '.' || householdId === '..'
      || !/^[0-9a-f]{64}$/.test(device.keyId) || device.key.type !== 'private' || device.key.extractable
      || !Array.isArray(items) || (typeof keys === 'function' ? !items.length || items.length > 100 : items.length > 1000)) throw new Error();
    const prepared = items.map(item => prepare(householdId, item));
    // 검색·통계 페이지에는 세션 공개키로 보호한 필드 키가 동봉되어 있습니다.
    const sealed = typeof keys !== 'function' ? keys : await keys(prepared.map(({ path, encrypted }) => ({
      path, fields: Object.fromEntries(encrypted.map(({ name, bytes }) =>
        [name, btoa(String.fromCharCode(...Array.from(bytes.subarray(0, 16))))])),
    })));
    if (sealed?.version !== 1 || sealed.keyId !== device.keyId) throw new Error();
    const maps = await openDevicePayload(device.key, householdId, 'field-keys', sealed);
    if (!Array.isArray(maps) || maps.length !== prepared.length) throw new Error();

    const encoder = new TextEncoder();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const open = async ({ path, encrypted }: ReturnType<typeof prepare>, index: number) => {
      const map = maps[index];
      if (!map || typeof map !== 'object' || Array.isArray(map) || Object.keys(map).length !== encrypted.length) {
        throw new Error();
      }
      const values: Record<string, unknown> = {};
      for (const { name, bytes } of encrypted) {
        if (!Object.hasOwn(map, name)) throw new Error();
        const raw = decodeDeviceBase64(map[name]);
        let key: CryptoKey;
        try {
          if (raw.length !== 32) throw new Error();
          key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
        } finally {
          raw.fill(0);
        }
        const additionalData = encoder.encode(JSON.stringify(['household-field-v1', householdId, path, name]));
        const clear = new Uint8Array(await crypto.subtle.decrypt({
          name: 'AES-GCM', iv: bytes.subarray(16, 28), additionalData,
        }, key, bytes.subarray(28)));
        try {
          values[name] = JSON.parse(decoder.decode(clear));
        } finally {
          clear.fill(0);
        }
      }
      return values;
    };
    // 한 번에 수천 개의 WebCrypto 작업을 만들지 않고 입력 순서를 유지합니다.
    const opened: Record<string, unknown>[] = [];
    for (let i = 0; i < prepared.length; i += 100) {
      opened.push(...await Promise.all(prepared.slice(i, i + 100).map((item, j) => open(item, i + j))));
    }
    return { items: opened };
  } catch (error) {
    // 권한·세션 복구에는 분류 코드만 사용합니다.
    const code = (error as { code?: unknown })?.code;
    const auth = ['FORBIDDEN', 'HOUSEHOLD_FORBIDDEN', 'functions/permission-denied', 'AUTH_REQUIRED', 'functions/unauthenticated'];
    throw Object.assign(new Error('DEVICE_FIELDS_INVALID'), typeof code === 'string' && auth.includes(code) ? { code } : {});
  }
}
