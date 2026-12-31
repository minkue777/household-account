import { decodeDeviceBase64 } from './deviceKeys';
import { validDeviceFieldName } from './deviceFields';
import { createHouseholdFieldDecryptor } from './deviceInbox';

const encoder = new TextEncoder();
type Item = { path: string; mode: 'open' | 'seal'; fields: Record<string, unknown> };

function base64(bytes: Uint8Array) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...Array.from(bytes.subarray(i, i + 8192)));
  return btoa(binary);
}

function validateItem(item: Item, householdId: string, dividendSettlement: boolean) {
  if (!item || typeof item.path !== 'string' || !['open', 'seal'].includes(item.mode) ||
      !item.fields || typeof item.fields !== 'object' || Array.isArray(item.fields)) throw new Error();
  const parts = item.path.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || part.includes('\0'))) throw new Error();
  const names = Object.keys(item.fields);
  if (parts[0] === 'operationsMigrationPlans') {
    if (!dividendSettlement || parts.length !== 4 || parts[2] !== 'candidates' ||
        item.mode !== 'open' || names.length !== 1 || names[0] !== 'targetData') throw new Error();
    return 'position';
  }
  if (parts[0] === 'households' ? parts[1] !== householdId || ![4, 6].includes(parts.length) :
        !(parts[0] === 'commandReceipts' && parts.length === 4 && parts[2] === 'receipts') &&
        !(parts.length === 2 && ['recurring_expenses', 'dividend_events', 'dividend_snapshots', 'expenses',
          'categories', 'budgetTransfers', 'merchant_rules', 'assets', 'stock_holdings', 'crypto_holdings', 'asset_history',
          'asset_snapshots', 'captureReceipts', 'shortcutReceipts', 'shortcutHttpReceipts', 'assetLifecycleAuditRecords',
          'outboxEvents'].includes(parts[0]))) throw new Error();
  if (!names.length || names.length > 128 || names.some(name => !validDeviceFieldName(name) || name in Object.prototype ||
      ['prototype', 'privateFieldsV1', 'privateHouseholdIdV1', 'householdId', 'encryptedHouseholdKey'].includes(name))) throw new Error();
  return undefined;
}

// 과거 계좌의 수량 근거만 답합니다. 이관 문서의 평단가·시세 등은 기기에 남깁니다.
function dividendPosition(value: Record<string, unknown>, householdId: string) {
  if (value?.householdId !== householdId || typeof value.assetId !== 'string' || !value.assetId ||
      typeof value.positionId !== 'string' || !value.positionId || typeof value.market !== 'string' ||
      typeof value.instrumentCode !== 'string') throw new Error();
  if (value.market !== 'KRX') return { householdId, market: value.market };
  const { assetId, positionId, market, instrumentCode, lifecycleState, quantity, aggregateVersion } = value;
  if (!Number.isFinite(quantity) || !Number.isSafeInteger(aggregateVersion)) throw new Error();
  return { householdId, assetId, positionId, market, instrumentCode, lifecycleState, quantity, aggregateVersion };
}

async function transform(key: CryptoKey, householdId: string, item: Item, decrypt: ReturnType<typeof createHouseholdFieldDecryptor>,
  dividendSettlement: boolean) {
  const kind = validateItem(item, householdId, dividendSettlement);
  const seal = item.mode === 'seal';
  return Object.fromEntries(await Promise.all(Object.entries(item.fields).map(async ([name, value]) => {
    const aad = encoder.encode(JSON.stringify(['household-field-v1', householdId, item.path, name]));
    if (!seal) {
      const bytes = decodeDeviceBase64(value);
      if (bytes.length <= 44) throw new Error();
      const clear = await decrypt(aad, bytes.subarray(0, 16), bytes.subarray(16));
      try {
        const opened = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(clear));
        return [name, kind === 'position' ? dividendPosition(opened, householdId) : opened];
      }
      finally { clear.fill(0); }
    }
    const bytes = crypto.getRandomValues(new Uint8Array(28));
    const fieldKey = await crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: bytes.subarray(0, 16), info: aad },
      key, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
    const params = { name: 'AES-GCM', iv: bytes.subarray(16, 28), additionalData: aad };
    const clear = encoder.encode(JSON.stringify(value));
    try {
      const ciphertext = new Uint8Array(await crypto.subtle.encrypt(params, fieldKey, clear));
      const joined = new Uint8Array(28 + ciphertext.length);
      joined.set(bytes);
      joined.set(ciphertext, 28);
      return [name, base64(joined)];
    } finally { clear.fill(0); }
  })));
}

// 응답에는 승인된 요청의 계산값 또는 저장용 암호문만 들어갑니다. 가구 키는 기기 밖으로 내보내지 않습니다.
export async function processDeviceBatch(key: CryptoKey, householdId: string, aad: string, payload: string,
  dividendSettlement = false) {
  const { aad: context, secret, items } = JSON.parse(payload);
  if (context !== aad || !Array.isArray(items) || !items.length || items.length > 100 ||
      typeof secret !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(secret)) throw new Error('INVALID_DEVICE_BATCH');
  const raw = decodeDeviceBase64(secret.replace(/-/g, '+').replace(/_/g, '/') + '=');
  let replyKey: CryptoKey;
  try { replyKey = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']); }
  finally { raw.fill(0); }
  const decrypt = createHouseholdFieldDecryptor(key, householdId);
  const values = await Promise.all(items.map(item => transform(key, householdId, item, decrypt, dividendSettlement)));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const clear = encoder.encode(JSON.stringify(values));
  try {
    const bytes = new Uint8Array(await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: encoder.encode(aad) }, replyKey, clear));
    const reply = new Uint8Array(12 + bytes.length);
    reply.set(iv);
    reply.set(bytes, 12);
    return base64(reply).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  } finally { clear.fill(0); }
}
