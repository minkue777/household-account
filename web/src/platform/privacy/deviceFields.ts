import { openDevicePayload, type SealedPayload } from './deviceKeys';

type Fields = { path: string; fields: Record<string, string> };

function decode(value: unknown) {
  if (typeof value !== 'string') throw new Error();
  const binary = atob(value);
  if (btoa(binary) !== value) throw new Error();
  return Uint8Array.from(binary, char => char.charCodeAt(0));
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
    if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(name)) throw new Error();
    // privateFieldsV1 = salt(16) + IV(12) + 암호문 + 인증 태그(16)
    const bytes = decode(value);
    if (bytes.length <= 44) throw new Error();
    const salt = btoa(String.fromCharCode(...Array.from(bytes.subarray(0, 16))));
    return { name, bytes, salt };
  });
  return { path, encrypted };
}

export async function openDeviceFields(
  householdId: string,
  device: { keyId: string; key: CryptoKey },
  items: Fields[],
  fetchKeys: (salts: Fields[]) => Promise<SealedPayload | undefined>,
): Promise<{ items: Record<string, unknown>[] }> {
  try {
    if (!householdId.trim() || /[\/\0]/.test(householdId) || householdId === '.' || householdId === '..'
      || !/^[0-9a-f]{64}$/.test(device.keyId) || device.key.type !== 'private' || device.key.extractable
      || !Array.isArray(items) || !items.length || items.length > 100) throw new Error();
    const prepared = items.map(item => prepare(householdId, item));
    const sealed = await fetchKeys(prepared.map(({ path, encrypted }) => ({
      path, fields: Object.fromEntries(encrypted.map(({ name, salt }) => [name, salt])),
    })));
    if (sealed?.version !== 1 || sealed.keyId !== device.keyId) throw new Error();
    const maps = await openDevicePayload(device.key, householdId, 'field-keys', sealed);
    if (!Array.isArray(maps) || maps.length !== prepared.length) throw new Error();

    const encoder = new TextEncoder();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const opened = await Promise.all(prepared.map(async ({ path, encrypted }, index) => {
      const map = maps[index];
      if (!map || typeof map !== 'object' || Array.isArray(map) || Object.keys(map).length !== encrypted.length) {
        throw new Error();
      }
      const values: Record<string, unknown> = {};
      for (const { name, bytes } of encrypted) {
        if (!Object.hasOwn(map, name)) throw new Error();
        const raw = decode(map[name]);
        if (raw.length !== 32) throw new Error();
        const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']).finally(() => raw.fill(0));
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
    }));
    return { items: opened };
  } catch (error) {
    // 권한·세션 복구에는 분류 코드만 사용합니다.
    const code = (error as { code?: unknown })?.code;
    const auth = ['FORBIDDEN', 'HOUSEHOLD_FORBIDDEN', 'functions/permission-denied', 'AUTH_REQUIRED', 'functions/unauthenticated'];
    throw Object.assign(new Error('DEVICE_FIELDS_INVALID'), typeof code === 'string' && auth.includes(code) ? { code } : {});
  }
}
