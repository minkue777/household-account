/** @jest-environment node */
import { clearClientSessionScope, requireClientSessionScope, setClientSessionScope } from '@/composition/clientSessionScope';
import { deviceBindings } from '@/platform/privacy/deviceBinding';
import { readExpenseStatistics } from '@/platform/reporting/expenseStatisticsReadModel';
import { closeExpenseSearchWindow, searchExpenses } from '@/features/ledger/application/ledgerExpenseSearch';

const mockQuery = jest.fn();
const mockOpen = jest.fn();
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
  gzipHeader: true, knownMonths: {} };

beforeEach(() => {
  setClientSessionScope(session);
  deviceBindings.set(requireClientSessionScope(), { keyId: 'key', publicKey: 'public', key: {} as CryptoKey });
  mockQuery.mockReset();
  mockOpen.mockReset().mockResolvedValue([row('a')]);
});
afterEach(() => {
  closeExpenseSearchWindow('opened');
  clearClientSessionScope();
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
