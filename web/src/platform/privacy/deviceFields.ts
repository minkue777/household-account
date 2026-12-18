import { decodeDeviceBase64, openDevicePayload, type SealedPayload } from './deviceKeys';

// 첫 요청 때 추가 스크립트를 받지 않도록 키 생성과 필드 복호화를 한 번에 불러옵니다.
export { createSessionKey } from './deviceKeys';

type Fields = { path: string; fields: Record<string, string> };
const PAGE_BATCH_SIZE = 200;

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
    // 일반 조회는 서버에 보낼 salt를 먼저 검증합니다. 동봉 키 페이지는 다음 조회를 막지 않도록
    // 암호문 변환도 아래 복호화 묶음 단위로 진행합니다.
    let prepared: ReturnType<typeof prepare>[] | undefined;
    let sealed: SealedPayload | undefined;
    if (typeof keys === 'function') {
      prepared = items.map(item => prepare(householdId, item));
      sealed = await keys(prepared.map(({ path, encrypted }) => ({
        path, fields: Object.fromEntries(encrypted.map(({ name, bytes }) =>
          [name, btoa(String.fromCharCode(...Array.from(bytes.subarray(0, 16))))])),
      })));
    } else {
      sealed = keys;
    }
    if (sealed?.version !== 1 || sealed.keyId !== device.keyId) throw new Error();
    const maps = await openDevicePayload(device.key, householdId, 'field-keys', sealed);
    if (!Array.isArray(maps) || maps.length !== items.length) throw new Error();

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
    if (prepared) return { items: await Promise.all(prepared.map(open)) };
    // WebKit에서 짧은 묶음마다 WebCrypto 완료를 기다리는 비용을 줄이고 입력·그리기 시간을 줍니다.
    const opened: Record<string, unknown>[] = [];
    for (let i = 0; i < items.length; i += PAGE_BATCH_SIZE) {
      if (items.length > PAGE_BATCH_SIZE) await new Promise<void>(resolve => setTimeout(resolve, 0));
      const batch = items.slice(i, i + PAGE_BATCH_SIZE).map(item => prepare(householdId, item));
      opened.push(...await Promise.all(batch.map((item, j) => open(item, i + j))));
    }
    return { items: opened };
  } catch (error) {
    // 권한·세션 복구에는 분류 코드만 사용합니다.
    const code = (error as { code?: unknown })?.code;
    const auth = ['FORBIDDEN', 'HOUSEHOLD_FORBIDDEN', 'functions/permission-denied', 'AUTH_REQUIRED', 'functions/unauthenticated'];
    throw Object.assign(new Error('DEVICE_FIELDS_INVALID'), typeof code === 'string' && auth.includes(code) ? { code } : {});
  }
}
