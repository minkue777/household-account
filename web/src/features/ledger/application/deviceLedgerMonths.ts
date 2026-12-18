import { getClientSessionScope, isClientSessionWriteBlocked, type ClientSessionScope } from '@/composition/clientSessionScope';
import type { CompactLedgerPage } from '@/platform/functions-api/householdQueryContract';
import { deviceBindings } from '@/platform/privacy/deviceBinding';
import { decodeDeviceBase64, openDevicePayload } from '@/platform/privacy/deviceKeys';
import { loadDeviceLedgerCache, maxBytes, maxMonths, type StoredMonth } from '@/platform/privacy/deviceLedgerCache';
import type { TransactionType } from '@/types/expense';

export type OpenLedgerRow = {
  id: string;
  data: Record<string, unknown>;
  values: Record<string, unknown>;
};

type Entry = StoredMonth & { key?: CryptoKey; persistent: boolean };
async function restore(scope: ClientSessionScope, current: () => boolean) {
  const disk = await loadDeviceLedgerCache(scope, current);
  const cache = new Map<string, Entry>();
  // 디스크에서 키는 읽지 않습니다. 조회 때 직접 파생하거나 인증한 응답에서 받습니다.
  disk?.entries.forEach(({ month, digest, iv, ciphertext }, id) =>
    cache.set(id, { month, digest, iv, ciphertext, persistent: true }));
  disk?.entries.clear();
  const save = () => disk?.save(new Map(Array.from(cache).filter(([, entry]) => entry.persistent)));
  return { cache, save, canPersist: !!disk };
}

// 메모리 키도 현재 로그인과 기기 개인키가 모두 같은 동안만 사용합니다.
const sessions = new WeakMap<ClientSessionScope, { device: CryptoKey; ready: ReturnType<typeof restore> }>();

export async function deviceLedgerMonths(scope: ClientSessionScope, device: CryptoKey, type: TransactionType,
  start: string, end: string, localKey?: CryptoKey) {
  const binding = deviceBindings.get(scope);
  const current = () => getClientSessionScope() === scope && scope.accessMode === 'member'
    && !isClientSessionWriteBlocked(scope) && binding?.key === device && deviceBindings.get(scope) === binding;
  const check = () => { if (!current()) throw new Error('DEVICE_SESSION_CHANGED'); };
  check();
  const previous = sessions.get(scope);
  const ready = previous?.device === device ? previous.ready : restore(scope, current);
  sessions.set(scope, { device, ready });
  const { cache, save, canPersist } = await ready;
  check();
  const keyFor = (month: string) => type + '/' + month;
  // 다른 창의 조회가 동시에 끝나더라도 요청 당시 알린 암호문만 사용합니다.
  const offered = new Map<string, Entry>();
  for (const [id, entry] of Array.from(cache)) {
    const month = entry.month;
    if (id === keyFor(month) && month >= start.slice(0, 7) && month <= end.slice(0, 7)) {
      offered.set(month, entry);
    }
  }
  const knownMonths = Object.fromEntries(Array.from(offered, ([month, e]) => [month, e.digest]));
  const aad = (month: string, digest: string) => new TextEncoder().encode(JSON.stringify([
    'ledger-month-v1', scope.principalUid, scope.memberId, scope.householdId, type, month, digest,
  ]));

  // 기존 월별 암호문도 읽을 수 있도록 서버와 동일한 회원·유형·월·해시를 사용합니다.
  function deriveMonth(key: CryptoKey, month: string, digest: string) {
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('INVALID_LEDGER_MONTH');
    const salt = Uint8Array.from(digest.match(/../g)!, pair => parseInt(pair, 16));
    const info = new TextEncoder().encode(JSON.stringify([
      'ledger-month-cache-key-v1', scope.householdId, scope.principalUid, scope.memberId, type, month, digest,
    ]));
    return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info },
      key, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }

  // 동일 페이지에서 기존 달을 읽고 변경된 달을 쓸 때 키 봉투는 한 번만 엽니다.
  let opened: { page: CompactLedgerPage; purpose: string; keys: Map<string, CryptoKey> } | undefined;
  async function monthKeys(page: CompactLedgerPage, purpose: string) {
    if (opened?.page === page && opened.purpose === purpose) return opened.keys;
    const keys = new Map<string, CryptoKey>();
    if (!page.sealedMonthKeys) return keys;
    if (page.sealedMonthKeys.keyId !== binding?.keyId || page.sealedMonthKeys.ciphertext.length > 16_384
      || page.sealedMonthKeys.wrappedKey.length !== 512 || page.sealedMonthKeys.iv.length !== 16) {
      throw new Error('INVALID_LEDGER_MONTH');
    }
    const map = await openDevicePayload(device, scope.householdId, 'ledger-month-keys-v1:' + purpose, page.sealedMonthKeys);
    if (!map || typeof map !== 'object' || Array.isArray(map) || Object.keys(map).length > maxMonths) {
      throw new Error('INVALID_LEDGER_MONTH');
    }
    await Promise.all(Object.entries(map).map(async ([month, value]) => {
      if (!Object.hasOwn(page.months, month)) throw new Error('INVALID_LEDGER_MONTH');
      const raw = decodeDeviceBase64(value);
      try {
        if (raw.length !== 32) throw new Error('INVALID_LEDGER_MONTH');
        keys.set(month, await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']));
      } finally {
        raw.fill(0);
      }
    }));
    check();
    opened = { page, purpose, keys };
    return keys;
  }

  async function read(page: CompactLedgerPage, purpose: string) {
    const reused = page.reusedMonths;
    // 재사용할 월이 없으면 원본 조회가 그대로 세션 전환 오류를 판정합니다.
    if (reused.length === 0) return [];
    check();
    if (new Set(reused).size !== reused.length) throw new Error('INVALID_LEDGER_MONTH');
    const entries = reused.map(month => {
      const entry = offered.get(month);
      if (!entry || entry.digest !== page.months[month]) throw new Error('INVALID_LEDGER_MONTH');
      return entry;
    });
    try {
      const keys = !localKey && entries.some(entry => !entry.key) ? await monthKeys(page, purpose) : undefined;
      const groups = await Promise.all(entries.map(async entry => {
        const key = localKey ? await deriveMonth(localKey, entry.month, entry.digest) : entry.key ?? keys?.get(entry.month);
        if (!key) throw new Error();
        const clear = new Uint8Array(await crypto.subtle.decrypt({
          name: 'AES-GCM', iv: entry.iv, additionalData: aad(entry.month, entry.digest),
        }, key, entry.ciphertext));
        try {
          const rows: OpenLedgerRow[] = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(clear));
          if (!Array.isArray(rows) || !rows.length) throw new Error();
          if (!localKey) entry.key = key;
          return rows;
        } finally {
          clear.fill(0);
        }
      }));
      check();
      return groups.flat();
    } catch {
      check();
      for (const entry of entries) {
        const id = keyFor(entry.month);
        if (cache.get(id) === entry) cache.delete(id);
      }
      void save();
      throw Object.assign(new Error('DEVICE_LEDGER_CACHE_UNAVAILABLE'), { code: 'DEVICE_LEDGER_CACHE_UNAVAILABLE' });
    }
  }

  async function remember(page: CompactLedgerPage, rows: OpenLedgerRow[], purpose: string) {
    check();
    const months = new Map<string, OpenLedgerRow[]>();
    for (const row of rows) {
      const month = (row.data.accountingDate as string).slice(0, 7);
      if (!months.has(month)) months.set(month, []);
      months.get(month)!.push(row);
    }
    if (months.size === 0) return;
    const keys = localKey ? undefined : await monthKeys(page, purpose);
    // 구버전 서버 또는 키가 없는 달은 메모리에만 둡니다.
    const temporary = keys && keys.size < Object.keys(page.months).length
      ? await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
      : undefined;
    // 검색의 원본 순서는 문서 ID 기준입니다. 최근 달부터 보존합니다.
    const selected = Array.from(months).sort(([a], [b]) => a.localeCompare(b)).slice(-maxMonths);
    const entries = await Promise.all(selected.map(async ([month, group]) => {
      const digest = page.months[month];
      const key = localKey ? await deriveMonth(localKey, month, digest) : keys?.get(month) ?? temporary;
      if (!key || !digest || page.reusedMonths.includes(month)) throw new Error('INVALID_LEDGER_MONTH');
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const clear = new TextEncoder().encode(JSON.stringify(group));
      try {
        const ciphertext = await crypto.subtle.encrypt({
          name: 'AES-GCM', iv, additionalData: aad(month, digest),
        }, key, clear);
        return [keyFor(month), { month, digest, key: localKey ? undefined : key, iv, ciphertext,
          persistent: !!localKey || !!keys?.has(month) }] as const;
      } finally {
        clear.fill(0);
      }
    }));
    check();
    for (const [id, entry] of entries) {
      cache.delete(id);
      cache.set(id, entry);
    }
    let bytes = 0;
    let count = 0;
    for (const [id, entry] of Array.from(cache).reverse()) {
      const size = entry.ciphertext.byteLength + entry.iv.byteLength;
      if (bytes + size > maxBytes || count === maxMonths) cache.delete(id);
      else { bytes += size; count++; }
    }
    await save();
  }
  return { knownMonths, read, remember, canPersist };
}
