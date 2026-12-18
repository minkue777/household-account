import { clearClientSessionScope, requireClientSessionScope, setClientSessionScope } from '@/composition/clientSessionScope';
import { deviceBindings } from '@/platform/privacy/deviceBinding';
import { readExpenseStatistics } from '@/platform/reporting/expenseStatisticsReadModel';
import { closeExpenseSearchWindow, searchExpenses } from '@/features/ledger/application/ledgerExpenseSearch';

const mockQuery = jest.fn();
const mockOpen = jest.fn();
jest.mock('@/composition/webQueryRuntime', () => ({ getHouseholdQueryClient: () => ({ execute: mockQuery }) }));
jest.mock('@/platform/privacy/deviceFields', () => ({ openDeviceFields: (...args: unknown[]) => mockOpen(...args) }));
jest.mock('@/platform/read-model/firestoreServerReadModel', () => ({ getDocsFromServer: jest.fn() }));
jest.mock('@/platform/read-model/firestoreReadModel', () => ({}));

const start = '2026-01-01';
const end = '2026-12-31';
const session = { householdId: 'home', principalUid: 'u', memberId: 'm', accessMode: 'member', sessionGeneration: 1 } as const;
const row = (id: string) => ({ id, data: { householdId: 'home', accountingDate: start }, fields: { amountInWon: 'encrypted' } });
const page = { kind: 'device', sealedKeys: { version: 1 }, transactions: [row('a')], scanned: 1,
  nextAfterId: null, nextAfterDate: null };
const next = { ...page, nextAfterId: 'after-a', nextAfterDate: start };
const item = { merchant: '테스트 서점', amountInWon: 7000, categoryId: 'etc' };

beforeEach(() => {
  setClientSessionScope(session);
  deviceBindings.set(requireClientSessionScope(), { keyId: 'key', publicKey: 'public', key: {} as CryptoKey });
  mockQuery.mockReset();
  mockOpen.mockReset().mockResolvedValue({ items: [item] });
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
      return { ...page, transactions: [row('b')] };
    });
  });
  mockOpen.mockImplementationOnce(async () => { await opened; return { items: [item] }; });
  const reading = readExpenseStatistics(start, end);
  await secondRequest;
  expect(mockOpen).toHaveBeenCalledTimes(1);
  expect(mockQuery).toHaveBeenLastCalledWith('ledger.get-range-page.v1', {
    transactionType: 'expense', startDate: start, endDate: end,
    afterId: 'after-a', afterDate: start, devicePublicKey: 'public',
  }, { householdId: 'home' });
  finish();
  const rows = await reading;
  expect(rows.map(e => e.id)).toEqual(['a', 'b']);
  expect(rows.reduce((sum, e) => sum + e.amount, 0)).toBe(14000);
});

it('빈 검색 페이지 뒤의 결과를 찾아 같은 창에서 서버에 검색어를 보내지 않고 재사용한다', async () => {
  mockQuery.mockResolvedValueOnce({ ...next, transactions: [], nextAfterDate: undefined })
    .mockResolvedValueOnce({ ...page, nextAfterDate: undefined });
  mockOpen.mockResolvedValueOnce({ items: [] });
  const options = { transactionType: 'expense', sourceWindow: 'opened' } as const;
  await expect(searchExpenses('서점', options)).resolves.toMatchObject([{ id: 'a', amount: 7000 }]);
  await expect(searchExpenses('다른 검색어', options)).resolves.toEqual([]);
  expect(mockQuery.mock.calls.map(([name, args]) => [name, args])).toEqual([
    ['ledger.get-search-page.v1', { transactionType: 'expense', devicePublicKey: 'public' }],
    ['ledger.get-search-page.v1', { transactionType: 'expense', devicePublicKey: 'public', afterId: 'after-a' }],
  ]);
});

it('일반 응답과 혼합 평문, 다른 가구, 중복 행, 잘못된 커서, 세션 전환을 거부한다', async () => {
  for (const response of [
    { kind: 'fallback' }, { ...page, kind: 'ready' }, { ...page, scanned: 0 },
    { ...next, nextAfterDate: '2027-01-01' },
    ...[{ householdId: 'other' }, { amountInWon: 33 }, { transactionType: 'income' }, { accountingDate: '2025-12-31' }]
      .map(patch => ({ ...page, transactions: [{ ...row('a'), data: { ...row('a').data, ...patch } }] })),
  ]) {
    mockQuery.mockResolvedValueOnce(response);
    await expect(readExpenseStatistics(start, end)).rejects.toThrow();
  }
  expect(mockOpen).not.toHaveBeenCalled();
  mockQuery.mockResolvedValueOnce(next).mockResolvedValueOnce(page);
  await expect(readExpenseStatistics(start, end)).rejects.toThrow('INVALID_LEDGER_ROW');
  mockQuery.mockResolvedValueOnce(page);
  mockOpen.mockImplementationOnce(async () => {
    setClientSessionScope({ ...session, sessionGeneration: 2 });
    return { items: [item] };
  });
  await expect(readExpenseStatistics(start, end)).rejects.toThrow('STATISTICS_SESSION_CHANGED');
});
