import type { ClientSessionScope } from '@/composition/clientSessionScope';
import type { CompactLedgerPage } from '@/platform/functions-api/householdQueryContract';
import type { TransactionType } from '@/types/expense';

export type OpenLedgerRow = {
  id: string;
  data: Record<string, unknown>;
  values: Record<string, unknown>;
};

interface Entry {
  month: string;
  digest: string;
  key: CryptoKey;
  iv: Uint8Array<ArrayBuffer>;
  ciphertext: ArrayBuffer;
}

// 검색창이 닫혀도 남는 것은 해당 기기 세션에서만 열 수 있는 암호문입니다.
// 서버가 현재 권한과 해당 페이지의 월별 해시를 다시 확인하기 전에는 열지 않습니다.
const sessions = new WeakMap<ClientSessionScope, { device: CryptoKey; cache: Map<string, Entry> }>();
const maxBytes = 8_000_000;
const maxMonths = 120;

export function deviceLedgerMonths(scope: ClientSessionScope, device: CryptoKey, type: TransactionType,
  start: string, end: string) {
  const keyFor = (month: string) => type + '/' + month;
  const previous = sessions.get(scope);
  const cache = previous?.device === device ? previous.cache : new Map<string, Entry>();
  sessions.set(scope, { device, cache });
  // 다른 창의 조회가 동시에 끝나더라도 요청 당시 알린 암호문만 사용합니다.
  const offered = new Map<string, Entry>();
  for (const [id, entry] of Array.from(cache)) {
    const month = entry.month;
    if (id === keyFor(month) && month >= start.slice(0, 7) && month <= end.slice(0, 7)) {
      offered.set(month, entry);
    }
  }
  const knownMonths = Object.fromEntries(Array.from(offered, ([month, e]) => [month, e.digest]));
  const aad = (month: string, digest: string) =>
    new TextEncoder().encode(JSON.stringify(['ledger-month-v1', scope.householdId, type, month, digest]));

  async function read(page: CompactLedgerPage) {
    const reused = new Set(page.reusedMonths);
    if (reused.size !== page.reusedMonths.length) throw new Error('INVALID_LEDGER_MONTH');
    const groups = await Promise.all(page.reusedMonths.map(async month => {
      const entry = offered.get(month);
      if (!entry || entry.digest !== page.months[month]) throw new Error('INVALID_LEDGER_MONTH');
      const clear = new Uint8Array(await crypto.subtle.decrypt({
        name: 'AES-GCM', iv: entry.iv, additionalData: aad(month, entry.digest),
      }, entry.key, entry.ciphertext));
      try {
        return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(clear)) as OpenLedgerRow[];
      } catch {
        throw new Error('INVALID_LEDGER_MONTH');
      } finally {
        clear.fill(0);
      }
    }));
    return groups.flat();
  }

  async function remember(page: CompactLedgerPage, rows: OpenLedgerRow[]) {
    const months = new Map<string, OpenLedgerRow[]>();
    for (const row of rows) {
      const month = (row.data.accountingDate as string).slice(0, 7);
      if (!months.has(month)) months.set(month, []);
      months.get(month)!.push(row);
    }
    if (months.size === 0) return;
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const entries = await Promise.all(Array.from(months).slice(-maxMonths).map(async ([month, group]) => {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const digest = page.months[month];
      const clear = new TextEncoder().encode(JSON.stringify(group));
      try {
        const ciphertext = await crypto.subtle.encrypt({
          name: 'AES-GCM', iv, additionalData: aad(month, digest),
        }, key, clear);
        return [keyFor(month), { month, digest, key, iv, ciphertext }] as const;
      } finally {
        clear.fill(0);
      }
    }));
    for (const [id, entry] of entries) {
      cache.delete(id);
      cache.set(id, entry);
    }
    let bytes = 0;
    let count = 0;
    for (const [id, entry] of Array.from(cache).reverse()) {
      bytes += entry.ciphertext.byteLength;
      if (bytes > maxBytes || ++count > maxMonths) cache.delete(id);
    }
  }
  return { knownMonths, read, remember };
}
