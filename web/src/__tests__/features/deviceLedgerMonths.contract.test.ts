/** @jest-environment node */
import { hkdfSync, randomBytes, type KeyObject } from 'node:crypto';
import { clearClientSessionScope, requireClientSessionScope, setClientSessionScope } from '@/composition/clientSessionScope';
import { deviceLedgerMonths, type OpenLedgerRow } from '@/features/ledger/application/deviceLedgerMonths';
import { deviceBindings } from '@/platform/privacy/deviceBinding';
import { clearDeviceLedgerCache, type StoredMonth } from '@/platform/privacy/deviceLedgerCache';
import { createSessionKey, type SealedPayload } from '@/platform/privacy/deviceKeys';
import type { CompactLedgerPage } from '@/platform/functions-api/householdQueryContract';

type Recipient = { keyId: string; publicKey: KeyObject };
const { parseDevicePublicKey, sealDevicePayload } = jest.requireActual<{
  parseDevicePublicKey(value: string): Recipient;
  sealDevicePayload(key: Recipient, id: string, purpose: string, value: unknown): SealedPayload;
}>('../../../../functions/src/adapters/firebase/privacy/devicePilot');

const actor = { householdId: '가구-id', principalUid: '사용자-id', memberId: '회원-id', accessMode: 'member' } as const;
const month = '2026-12';
const digest = 'a'.repeat(64);
const purpose = 'ledger-fixture';
const monthKey = randomBytes(32).toString('base64');
const row: OpenLedgerRow = {
  id: '거래-id', data: { householdId: actor.householdId, accountingDate: month + '-14', aggregateVersion: 1 },
  values: { amountInWon: 15000, merchant: '가맹점', memo: '개인 메모', tags: ['태그'] },
};
type Session = Awaited<ReturnType<typeof createSessionKey>>;
let first: Session;
let second: Session;
let generation = 0;
let stored: { owner: string; entries: Map<string, StoredMonth> } | undefined;
let failWrite = false;
let failRead = false;

// 테스트 저장소는 IndexedDB에 넘기는 객체만 관찰합니다. 키 발급·봉인·인증·복호화는 실제 구현을 씁니다.
const database = {
  transaction() {
    const tx = {
      oncomplete: () => {},
      objectStore: () => ({
        get() {
          if (failRead) throw new Error('access denied');
          const request = { result: stored && { ...stored, entries: new Map(stored.entries) }, onsuccess: () => {} };
          queueMicrotask(() => request.onsuccess());
          return request;
        },
        put(value: typeof stored) {
          if (failWrite) throw new Error('quota');
          stored = value;
        },
        clear() { stored = undefined; },
      }),
    };
    queueMicrotask(() => tx.oncomplete());
    return tx;
  },
};

beforeAll(async () => {
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: {
    open() {
      const request = { result: database, onsuccess: () => {} };
      queueMicrotask(() => request.onsuccess());
      return request;
    },
  } });
  [first, second] = await Promise.all([createSessionKey(), createSessionKey()]);
}, 30_000);
afterAll(() => { Reflect.deleteProperty(globalThis, 'indexedDB'); });
afterEach(() => {
  clearClientSessionScope();
  stored = undefined;
  failWrite = false;
  failRead = false;
});

function login(device: Session, changes: Partial<Record<'principalUid' | 'memberId' | 'householdId', string>> = {}) {
  setClientSessionScope({ ...actor, ...changes, sessionGeneration: ++generation });
  deviceBindings.set(requireClientSessionScope(), device);
}
function load(type: 'expense' | 'income' = 'expense', localKey?: CryptoKey) {
  const scope = requireClientSessionScope();
  return deviceLedgerMonths(scope, deviceBindings.get(scope)!.key, type, '0001-01-01', '9999-12-31', localKey);
}
function response(device: Session, reused = false, keys: Record<string, string> = { [month]: monthKey }): CompactLedgerPage {
  const sealedMonthKeys = sealDevicePayload(parseDevicePublicKey(device.publicKey), actor.householdId,
    'ledger-month-keys-v1:' + purpose, keys);
  return {
    kind: 'compact', months: { [month]: digest }, reusedMonths: reused ? [month] : [],
    sealedRows: sealedMonthKeys, sealedMonthKeys, scanned: 1, nextAfterId: null,
  };
}
async function populate() {
  login(first);
  await (await load()).remember(response(first), [row], purpose);
}

it('같은 가구 키로 만든 월별 사본은 등록 전후 서로 호환되며 키가 다르면 메모리 사본도 열지 않는다', async () => {
  const master = randomBytes(32);
  const local = await crypto.subtle.importKey('raw', master, 'HKDF', false, ['deriveKey']);
  const wrong = await crypto.subtle.importKey('raw', randomBytes(32), 'HKDF', false, ['deriveKey']);
  const info = Buffer.from(JSON.stringify([
    'ledger-month-cache-key-v1', actor.householdId, actor.principalUid, actor.memberId, 'expense', month, digest,
  ]));
  const key = Buffer.from(hkdfSync('sha256', master, Buffer.from(digest, 'hex'), info, 32)).toString('base64');
  login(first);
  await (await load()).remember(response(first, false, { [month]: key }), [row], purpose);
  login(second);
  const saved = await load('expense', local);
  const localPage = { ...response(second, true), sealedMonthKeys: undefined };
  await expect(saved.read(localPage, purpose)).resolves.toEqual([row]);
  await saved.remember({ ...localPage, reusedMonths: [] }, [row], purpose);
  login(first);
  await expect((await load()).read(response(first, true, { [month]: key }), purpose)).resolves.toEqual([row]);
  await expect((await load('expense', wrong)).read(localPage, purpose)).rejects
    .toMatchObject({ code: 'DEVICE_LEDGER_CACHE_UNAVAILABLE' });
});

it('검색을 마친 뒤 디스크에는 암호문만 남고 재실행하면 새 세션에 동봉된 키로만 복원한다', async () => {
  await populate();
  expect(Object.keys(stored!).sort()).toEqual(['entries', 'owner']);
  expect(stored!.owner).toMatch(/^[a-zA-Z0-9+/]{43}=$/);
  const entries = Array.from(stored!.entries);
  expect(entries).toHaveLength(1);
  const [, item] = entries[0];
  expect(Object.keys(item).sort()).toEqual(['ciphertext', 'digest', 'iv', 'month']);
  const visible = JSON.stringify(entries) + new TextDecoder().decode(item.ciphertext);
  for (const value of [actor.principalUid, actor.memberId, actor.householdId, row.id, '가맹점', '개인 메모', monthKey]) {
    expect(visible.includes(value)).toBe(false);
  }
  login(second);
  const cache = await load();
  expect(cache.canPersist).toBe(true);
  expect(cache.knownMonths).toEqual({ [month]: digest });
  await expect(cache.read(response(second, true), purpose)).resolves.toEqual([row]);
  expect((await load('income')).knownMonths).toEqual({});
  await expect(cache.read({ ...response(second, true), months: { [month]: 'b'.repeat(64) } }, purpose))
    .rejects.toThrow('INVALID_LEDGER_MONTH');
});

it.each(['키 누락', '세션', '용도', '손상', '다른 키'])('디스크 복원 실패 시 해당 사본을 빼고 원본 재조회 신호를 낸다 (%s)', async reason => {
  await populate();
  if (reason === '손상') new Uint8Array(Array.from(stored!.entries.values())[0].ciphertext)[0] ^= 1;
  login(second);
  const cache = await load();
  const page = response(reason === '세션' ? first : second, true, reason === '키 누락' ? {}
    : reason === '다른 키' ? { [month]: randomBytes(32).toString('base64') } : undefined);
  await expect(cache.read(page, reason === '용도' ? 'different' : purpose))
    .rejects.toMatchObject({ code: 'DEVICE_LEDGER_CACHE_UNAVAILABLE' });
  expect((await load()).knownMonths).toEqual({});
});

it.each(['principalUid', 'memberId', 'householdId'] as const)('사용자 범위 변경 시 이전 월을 제안하거나 다시 저장하지 않는다 (%s)', async field => {
  await populate();
  const old = await load();
  login(second, { [field]: 'another' });
  expect((await load()).knownMonths).toEqual({});
  expect(stored).toBeUndefined();
  await expect(old.remember(response(first), [row], purpose)).rejects.toThrow('DEVICE_SESSION_CHANGED');
});

it('로그아웃 시 캐시를 지우며 같은 가구로 재로그인해도 복원하지 않는다', async () => {
  await populate();
  clearClientSessionScope();
  await clearDeviceLedgerCache();
  expect(stored).toBeUndefined();
  login(second);
  expect((await load()).knownMonths).toEqual({});
});

it('디스크에 임의로 끼워 넣은 복호화 키는 새 서버 승인 없이 사용하지 않는다', async () => {
  await populate();
  const injected = await crypto.subtle.importKey('raw', Buffer.from(monthKey, 'base64'), 'AES-GCM', false, ['decrypt']);
  Object.assign(Array.from(stored!.entries.values())[0], { key: injected });
  login(second);
  const cache = await load();
  await expect(cache.read(response(second, true, {}), purpose)).rejects.toMatchObject({ code: 'DEVICE_LEDGER_CACHE_UNAVAILABLE' });
});

it.each(['구형 응답', '키 생략', '저장 실패'])('디스크를 사용하지 못해도 같은 로그인 메모리에서만 재사용한다 (%s)', async reason => {
  login(first);
  failWrite = reason === '저장 실패';
  const page = response(first, false, reason === '키 생략' ? {} : undefined);
  if (reason === '구형 응답') delete page.sealedMonthKeys;
  await (await load()).remember(page, [row], purpose);
  expect(stored?.entries.size ?? 0).toBe(0);
  await expect((await load()).read({ ...page, reusedMonths: [month] }, purpose)).resolves.toEqual([row]);
  login(second);
  expect((await load()).knownMonths).toEqual({});
});

it('저장소 접근 불가 시 디스크 준비를 건너뛰고 현재 세션에서만 재사용할 수 있다', async () => {
  login(first);
  failRead = true;
  const cache = await load();
  expect(cache.canPersist).toBe(false);
  expect(cache.knownMonths).toEqual({});
  await cache.remember(response(first), [row], purpose);
  expect(stored).toBeUndefined();
  await expect((await load()).read(response(first, true), purpose)).resolves.toEqual([row]);
});

it('기기 키 교체와 권한 상실은 디스크 재조회 재시도로 처리하지 않는다', async () => {
  await populate();
  const cache = await load();
  deviceBindings.set(requireClientSessionScope(), second);
  await expect(cache.read(response(first, true), purpose)).rejects.toThrow('DEVICE_SESSION_CHANGED');
  clearClientSessionScope();
  await expect(cache.read(response(first, true), purpose)).rejects.toThrow('DEVICE_SESSION_CHANGED');
});

it('120개월과 8MB 한도를 모두 지킨다', async () => {
  login(first);
  const ledger = await load();
  const dates = Array.from({ length: 120 }, (_, index) => (1990 + index) + '-01');
  const page = response(first, false, Object.fromEntries(dates.map(date => [date, monthKey])));
  page.months = Object.fromEntries(dates.map(date => [date, digest]));
  const rows = dates.map(date => ({ ...row, id: date, data: { ...row.data, accountingDate: date + '-01' } }));
  const older = { ...row, id: 'older', data: { ...row.data, accountingDate: '1989-01-01' } };
  page.months['1989-01'] = digest;
  await ledger.remember(page, [...rows, older], purpose);
  expect(stored!.entries.size).toBe(120);
  expect((await load()).knownMonths['1989-01']).toBeUndefined();
  await ledger.remember(response(first), [row], purpose);
  expect(stored!.entries.size).toBe(120);
  expect((await load()).knownMonths[dates[0]]).toBeUndefined();
  await ledger.remember(response(first), [{ ...row, values: { memo: 'x'.repeat(8_000_000) } }], purpose);
  const size = Array.from(stored!.entries.values()).reduce((sum, e) => sum + e.iv.length + e.ciphertext.byteLength, 0);
  expect(size).toBeGreaterThan(0);
  expect(size).toBeLessThanOrEqual(8_000_000);
});
