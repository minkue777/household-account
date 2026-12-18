/** @jest-environment node */
import { clearClientSessionScope, requireClientSessionScope, setClientSessionScope } from '@/composition/clientSessionScope';
import { deviceBindings } from '@/platform/privacy/deviceBinding';
import { recoveryEnabled } from '@/platform/privacy/recoveryMarker';
import { activeRecoveryKey } from '@/platform/privacy/recoverySession';
import * as storage from '@/platform/privacy/deviceLedgerCache';
import { prepareDeviceLedgerYear } from '@/features/ledger/application/deviceLedgerRead';
import { resolveExpenseStatisticsPeriod } from '@/features/reporting/statisticsPeriod';
import { readExpenseStatistics } from '@/platform/reporting/expenseStatisticsReadModel';
import { closeExpenseSearchWindow, searchExpenses } from '@/features/ledger/application/ledgerExpenseSearch';

const mockQuery = jest.fn();
const mockOpen = jest.fn();
jest.mock('@/platform/privacy/recoveryMarker', () => ({ recoveryEnabled: jest.fn() }));
jest.mock('@/platform/privacy/recoverySession', () => ({ activeRecoveryKey: jest.fn() }));
jest.mock('@/platform/privacy/deviceLedgerCache', () => ({
  ...jest.requireActual('@/platform/privacy/deviceLedgerCache'), loadDeviceLedgerCache: jest.fn(),
}));
jest.mock('@/composition/webQueryRuntime', () => ({ getHouseholdQueryClient: () => ({ execute: mockQuery }) }));
jest.mock('@/platform/privacy/deviceLedgerPacket', () => ({ openLedgerPacket: (...args: unknown[]) => mockOpen(...args) }));
jest.mock('@/platform/read-model/firestoreServerReadModel', () => ({ getDocsFromServer: jest.fn() }));
jest.mock('@/platform/read-model/firestoreReadModel', () => ({}));

const start = '2026-01-01';
const end = '2026-12-31';
const session = { householdId: 'home', principalUid: 'u', memberId: 'm', accessMode: 'member', sessionGeneration: 1 } as const;
const item = { merchant: '테스트 서점', amountInWon: 7000, categoryId: 'etc' };
const row = (id: string, date = start) => ({ id, data: { householdId: 'home', accountingDate: date }, values: item });
const months = { '2026-01': 'a'.repeat(64) };
const page = { kind: 'compact', sealedRows: { version: 1, ciphertext: 'sealed' }, months, reusedMonths: [],
  scanned: 1, nextAfterId: null, nextAfterDate: null };
const next = { ...page, nextAfterId: 'after-a', nextAfterDate: start };
const request = { transactionType: 'expense', devicePublicKey: 'public', deviceFormat: 'compact-v1',
  gzipHeader: true, monthCache: true, knownMonths: {} };

beforeEach(() => {
  setClientSessionScope(session);
  deviceBindings.set(requireClientSessionScope(), { keyId: 'key', publicKey: 'public', key: {} as CryptoKey });
  jest.mocked(recoveryEnabled).mockReset().mockResolvedValue(false);
  jest.mocked(activeRecoveryKey).mockReset();
  mockQuery.mockReset();
  mockOpen.mockReset().mockResolvedValue([row('a')]);
});
afterEach(() => {
  closeExpenseSearchWindow('opened');
  clearClientSessionScope();
  jest.mocked(storage.loadDeviceLedgerCache).mockReset();
});

it('등록 기기의 검색·통계는 월별 사본과 기기용 형식을 공유하고 검색어와 키를 전송하지 않는다', async () => {
  const key = await crypto.subtle.importKey('raw', new Uint8Array(32), 'HKDF', false, ['deriveKey']);
  jest.mocked(recoveryEnabled).mockResolvedValue(true);
  jest.mocked(activeRecoveryKey).mockResolvedValue(key);
  mockQuery.mockResolvedValueOnce({ ...page, nextAfterDate: undefined })
    .mockResolvedValueOnce({ ...page, reusedMonths: ['2026-01'] });
  mockOpen.mockResolvedValueOnce([row('a')]).mockResolvedValueOnce([]);
  await expect(searchExpenses('서점', { transactionType: 'expense', sourceWindow: 'opened' }))
    .resolves.toMatchObject([{ amount: 7000 }]);
  await expect(readExpenseStatistics(start, end, { onOverview: jest.fn() })).resolves.toMatchObject([{ amount: 7000 }]);
  const local = { ...request, deviceFormat: 'compact-local-v1' };
  expect(mockQuery.mock.calls.map(([, payload]) => payload)).toEqual([
    local, { ...local, knownMonths: months, startDate: start, endDate: end, overview: true },
  ]);
  expect(mockOpen.mock.calls.map(([, , purpose, , localKey]) => [JSON.parse(purpose)[0], localKey === key]))
    .toEqual([['ledger-compact-local-v1', true], ['ledger-compact-local-v1', true]]);
});

it('등록 기기의 키 누락·거부·세션 변경·구형 응답 오류는 기존 방식의 재요청을 하지 않는다', async () => {
  const key = await crypto.subtle.importKey('raw', new Uint8Array(32), 'HKDF', false, ['deriveKey']);
  jest.mocked(recoveryEnabled).mockResolvedValue(true);
  jest.mocked(activeRecoveryKey).mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error('denied')).mockResolvedValue(key);
  await expect(readExpenseStatistics(start, end)).rejects.toThrow('RECOVERY_KEY_MISSING');
  await expect(readExpenseStatistics(start, end)).rejects.toThrow('denied');
  expect(mockQuery).not.toHaveBeenCalled();
  mockQuery.mockResolvedValueOnce({ ...page, sealedMonthKeys: {} }).mockRejectedValueOnce(new Error('forbidden'));
  await expect(readExpenseStatistics(start, end)).rejects.toThrow('INVALID_LEDGER_PAGE');
  await expect(readExpenseStatistics(start, end)).rejects.toThrow('forbidden');
  jest.mocked(activeRecoveryKey).mockImplementationOnce(async () => { clearClientSessionScope(); return key; });
  await expect(readExpenseStatistics(start, end)).rejects.toThrow('DEVICE_SESSION_CHANGED');
  expect(mockQuery.mock.calls.map(([, payload]) => payload.deviceFormat)).toEqual(['compact-local-v1', 'compact-local-v1']);
  expect(mockOpen).not.toHaveBeenCalled();
});

it('기기 사본이 없을 때만 기본 통계 기간을 준비하고 중복 예약을 합친다', async () => {
  const scope = requireClientSessionScope();
  const { startDate, endDate } = resolveExpenseStatisticsPeriod('1year', '', '');
  const currentMonth = startDate.slice(0, 7);
  jest.mocked(storage.loadDeviceLedgerCache).mockResolvedValue({ entries: new Map(), save: jest.fn() });
  mockQuery.mockResolvedValueOnce({ ...page, months: { [currentMonth]: '1'.repeat(64) } });
  mockOpen.mockResolvedValueOnce([row('a', startDate)]);
  await Promise.all([prepareDeviceLedgerYear(scope), prepareDeviceLedgerYear(scope)]);
  await prepareDeviceLedgerYear(scope);
  expect(mockQuery.mock.calls).toEqual([['ledger.get-range-page.v1',
    { ...request, startDate, endDate }, { householdId: 'home' }]]);
});

it('기기 사본이 있으면 준비용 전송을 생략하고 손상된 사본은 같은 권한으로 한 번만 다시 읽는다', async () => {
  const scope = requireClientSessionScope();
  const entries = new Map([['expense/2026-01', {
    month: '2026-01', digest: months['2026-01'], iv: new Uint8Array(12), ciphertext: new ArrayBuffer(32),
  }]]);
  jest.mocked(storage.loadDeviceLedgerCache).mockResolvedValue({ entries, save: jest.fn() });
  await prepareDeviceLedgerYear(scope);
  expect(mockQuery).not.toHaveBeenCalled();
  mockQuery.mockResolvedValueOnce({ ...page, reusedMonths: ['2026-01'] }).mockResolvedValueOnce(page);
  mockOpen.mockResolvedValueOnce([]);
  await expect(readExpenseStatistics(start, end)).resolves.toEqual([expect.objectContaining({ merchant: item.merchant })]);
  expect(mockQuery.mock.calls.map(([, p]) => p.knownMonths)).toEqual([months, {}]);
});

it('첫 페이지를 여는 중 다음 페이지를 받되 통계는 두 페이지를 모두 확인한 뒤에만 돌려준다', async () => {
  let finish!: () => void;
  const opened = new Promise<void>(resolve => { finish = resolve; });
  const secondRequest = new Promise<void>(resolve => {
    mockQuery.mockResolvedValueOnce(next).mockImplementationOnce(async () => {
      resolve();
      return page;
    });
  });
  mockOpen.mockImplementationOnce(async () => { await opened; return [row('a')]; }).mockResolvedValueOnce([row('b')]);
  const reading = readExpenseStatistics(start, end);
  await secondRequest;
  expect(mockOpen).toHaveBeenCalledTimes(1);
  expect(mockQuery).toHaveBeenLastCalledWith('ledger.get-range-page.v1', {
    ...request, startDate: start, endDate: end,
    afterId: 'after-a', afterDate: start,
  }, { householdId: 'home' });
  finish();
  const rows = await reading;
  expect(rows.map(e => e.id)).toEqual(['a', 'b']);
  expect(rows.reduce((sum, e) => sum + e.amount, 0)).toBe(14000);
});

it('빈 검색 페이지 뒤의 결과를 찾아 같은 창에서 서버에 검색어를 보내지 않고 재사용한다', async () => {
  mockQuery.mockResolvedValueOnce({ ...next, months: {}, nextAfterDate: undefined })
    .mockResolvedValueOnce({ ...page, nextAfterDate: undefined });
  mockOpen.mockResolvedValueOnce([]);
  const options = { transactionType: 'expense', sourceWindow: 'opened' } as const;
  await expect(searchExpenses('서점', options)).resolves.toMatchObject([{ id: 'a', amount: 7000 }]);
  await expect(searchExpenses('다른 검색어', options)).resolves.toEqual([]);
  expect(mockQuery.mock.calls.map(([name, args]) => [name, args])).toEqual([
    ['ledger.get-search-page.v1', request],
    ['ledger.get-search-page.v1', { ...request, afterId: 'after-a' }],
  ]);
});

it('일반 응답과 혼합 평문, 다른 가구, 중복 행, 잘못된 커서, 세션 전환을 거부한다', async () => {
  for (const response of [
    { kind: 'fallback' }, { ...page, kind: 'ready' }, { ...page, kind: 'device' }, { ...page, scanned: 5001 },
    { ...next, nextAfterDate: '2027-01-01' }, { ...page, months: { '2026-01': 'bad' } },
  ]) {
    mockQuery.mockResolvedValueOnce(response);
    await expect(readExpenseStatistics(start, end)).rejects.toThrow();
  }
  expect(mockOpen).not.toHaveBeenCalled();
  for (const patch of [{ householdId: 'other' }, { amountInWon: 33 }, { transactionType: 'income' }, { accountingDate: '2025-12-31' }]) {
    mockQuery.mockResolvedValueOnce(page);
    mockOpen.mockResolvedValueOnce([{ ...row('a'), data: { ...row('a').data, ...patch } }]);
    await expect(readExpenseStatistics(start, end)).rejects.toThrow('INVALID_LEDGER_ROW');
  }
  mockQuery.mockResolvedValueOnce({ ...page, scanned: 0 });
  await expect(readExpenseStatistics(start, end)).rejects.toThrow('INVALID_LEDGER_PAGE');
  mockQuery.mockResolvedValueOnce(page);
  mockOpen.mockResolvedValueOnce([{ ...row('a'), values: { ...item, rawText: '원문' } }]);
  await expect(readExpenseStatistics(start, end)).rejects.toThrow('INVALID_LEDGER_ROW');
  mockQuery.mockResolvedValueOnce(next).mockResolvedValueOnce(page);
  await expect(readExpenseStatistics(start, end)).rejects.toThrow('INVALID_LEDGER_ROW');
  mockQuery.mockResolvedValueOnce(page);
  mockOpen.mockImplementationOnce(async () => {
    setClientSessionScope({ ...session, sessionGeneration: 2 });
    return [row('a')];
  });
  await expect(readExpenseStatistics(start, end)).rejects.toThrow('STATISTICS_SESSION_CHANGED');
});

it('검색 후 통계는 다시 권한을 확인하고 변경된 달만 교체하며 사라진 달은 빼고 날짜순으로 정렬한다', async () => {
  const february = { '2026-02': 'b'.repeat(64) };
  const march = { '2026-03': 'c'.repeat(64) };
  const all = { ...months, ...february, ...march };
  mockQuery.mockResolvedValueOnce({ ...page, months: all, scanned: 3 });
  mockOpen.mockResolvedValueOnce([row('a', '2026-03-11'), row('b', '2026-02-11'), row('c')]);
  const options = { transactionType: 'expense', sourceWindow: 'opened' } as const;
  await expect(searchExpenses('서점', options)).resolves.toHaveLength(3);
  closeExpenseSearchWindow('opened');
  mockQuery.mockResolvedValueOnce({ ...page, months: { ...months, '2026-03': 'd'.repeat(64) },
    reusedMonths: ['2026-01'], scanned: 3 });
  mockOpen.mockResolvedValueOnce([{ ...row('a', '2026-03-11'), values: { ...item, amountInWon: 123 } }]);
  const found = await readExpenseStatistics(start, end);
  expect(mockQuery).toHaveBeenLastCalledWith('ledger.get-range-page.v1',
    { ...request, startDate: start, endDate: end, knownMonths: all }, { householdId: 'home' });
  expect(found.map(e => [e.id, e.amount])).toEqual([['c', 7000], ['a', 123]]);
  mockQuery.mockRejectedValueOnce(new Error('denied'));
  await expect(readExpenseStatistics(start, end)).rejects.toThrow('denied');
});

it('다른 세션과 수입, 해시 불일치 응답에는 기존 지출을 재사용하지 않는다', async () => {
  mockQuery.mockResolvedValueOnce(page);
  await readExpenseStatistics(start, end);
  const reused = { ...page, reusedMonths: ['2026-01'] };
  mockQuery.mockResolvedValueOnce({ ...reused, months: { '2026-01': 'f'.repeat(64) } });
  mockOpen.mockResolvedValueOnce([]);
  await expect(readExpenseStatistics(start, end)).rejects.toThrow('INVALID_LEDGER_MONTH');
  mockQuery.mockResolvedValueOnce(reused);
  mockOpen.mockResolvedValueOnce([]);
  await expect(searchExpenses('서점', { transactionType: 'income', sourceWindow: 'opened' })).rejects.toThrow();
  expect(mockQuery.mock.calls.at(-1)![1].knownMonths).toEqual({});
  setClientSessionScope({ ...session, sessionGeneration: 2 });
  deviceBindings.set(requireClientSessionScope(), { keyId: 'new', publicKey: 'new', key: {} as CryptoKey });
  mockQuery.mockResolvedValueOnce(reused);
  mockOpen.mockResolvedValueOnce([]);
  await expect(readExpenseStatistics(start, end)).rejects.toThrow('INVALID_LEDGER_MONTH');
  expect(mockQuery.mock.calls.at(-1)![1].knownMonths).toEqual({});
});

it('통계 요약은 마지막 페이지 검증 후에만 보이고 상세 데이터는 월 사본으로 따로 저장한다', async () => {
  const onOverview = jest.fn();
  const short = (id: string) => ({ ...row(id), values: { amountInWon: 7000, categoryId: 'etc' } });
  mockQuery.mockResolvedValueOnce(next).mockResolvedValueOnce(page)
    .mockResolvedValueOnce({ ...page, scanned: 2 });
  mockOpen.mockResolvedValueOnce([short('a')]).mockImplementationOnce(async () => {
    expect(onOverview).not.toHaveBeenCalled();
    return [short('b')];
  }).mockImplementationOnce(async () => {
    expect(onOverview).toHaveBeenCalledTimes(1);
    expect(onOverview.mock.calls[0][0].map((e: { amount: number }) => e.amount)).toEqual([7000, 7000]);
    return [row('a'), row('b')];
  });
  expect((await readExpenseStatistics(start, end, { onOverview })).map(e => e.merchant)).toEqual([item.merchant, item.merchant]);
  expect(mockQuery.mock.calls.map(([, p]) => [p.overview, p.knownMonths])).toEqual([[true, {}], [true, {}], [undefined, {}]]);
  mockQuery.mockResolvedValueOnce({ ...page, reusedMonths: ['2026-01'], scanned: 2 });
  mockOpen.mockResolvedValueOnce([]);
  expect((await readExpenseStatistics(start, end, { onOverview })).map(e => e.merchant)).toEqual([item.merchant, item.merchant]);
  expect(mockQuery).toHaveBeenCalledTimes(4);
  expect(onOverview).toHaveBeenCalledTimes(1);
});

it('뒤늦게 끝난 이전 통계는 숨기되 동시에 연 검색은 같은 상세 암호문을 다시 내려받지 않는다', async () => {
  let finish!: () => void;
  let stale = false;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const detailsRequested = new Promise<void>(resolve => {
    mockQuery.mockResolvedValueOnce(page).mockImplementationOnce(async () => {
      resolve();
      await gate;
      return page;
    }).mockImplementationOnce(async (_, payload) => {
      expect(payload.knownMonths).toEqual(months);
      return { ...page, reusedMonths: ['2026-01'] };
    });
  });
  mockOpen.mockResolvedValueOnce([{ ...row('a'), values: { amountInWon: 7000 } }])
    .mockResolvedValueOnce([row('a')]).mockResolvedValueOnce([]);
  const stats = readExpenseStatistics(start, end, {
    onOverview: jest.fn(), assertCurrent: () => { if (stale) throw new Error('expired'); },
  });
  const expired = expect(stats).rejects.toThrow('expired');
  await detailsRequested;
  stale = true;
  const search = searchExpenses('서점', { transactionType: 'expense', sourceWindow: 'opened' });
  finish();
  await expired;
  await expect(search).resolves.toEqual([expect.objectContaining({ merchant: item.merchant })]);
  expect(mockQuery).toHaveBeenCalledTimes(3);
});

it('검색이 먼저 시작돼도 통계 합계는 기다리지 않고 뒤따르는 상세만 같은 달의 전송을 공유한다', async () => {
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const requested = new Promise<void>(resolve => {
    mockQuery.mockImplementationOnce(async () => {
      resolve();
      await gate;
      return page;
    }).mockResolvedValueOnce(page).mockImplementationOnce(async (_, payload) => {
      expect(payload.knownMonths).toEqual(months);
      return { ...page, reusedMonths: ['2026-01'] };
    });
  });
  mockOpen.mockResolvedValueOnce([{ ...row('a'), values: { amountInWon: 7000, categoryId: 'etc' } }])
    .mockResolvedValueOnce([row('a')]).mockResolvedValueOnce([]);
  const search = searchExpenses('서점', { transactionType: 'expense', sourceWindow: 'opened' });
  await requested;
  const onOverview = jest.fn();
  const stats = readExpenseStatistics(start, end, { onOverview });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(onOverview).toHaveBeenCalledWith([expect.objectContaining({ amount: 7000 })]);
  expect(mockQuery).toHaveBeenCalledTimes(2);
  finish();
  await expect(search).resolves.toEqual([expect.objectContaining({ merchant: item.merchant })]);
  await expect(stats).resolves.toEqual([expect.objectContaining({ merchant: item.merchant })]);
  expect(mockQuery).toHaveBeenCalledTimes(3);
});

it('통계 요약의 다음 페이지가 실패하면 일부 합계나 상세 요청을 만들지 않는다', async () => {
  const onOverview = jest.fn();
  mockQuery.mockResolvedValueOnce(next).mockRejectedValueOnce(new Error('denied'));
  await expect(readExpenseStatistics(start, end, { onOverview })).rejects.toThrow('denied');
  expect(onOverview).not.toHaveBeenCalled();
  expect(mockQuery).toHaveBeenCalledTimes(2);
});
