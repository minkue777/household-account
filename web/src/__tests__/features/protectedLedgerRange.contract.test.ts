/** @jest-environment node */
import { createHash } from 'node:crypto';
import { onSnapshot } from 'firebase/firestore';
import { clearClientSessionScope, requireClientSessionScope, setClientSessionScope } from '@/composition/clientSessionScope';
import { requestAuthoritativeMembershipResolution } from '@/features/access-household/application/membershipResolutionRecovery';
import { subscribeToDateRangeExpenses } from '@/features/ledger/application/ledgerExpenseReads';
import { ledgerOptimisticProjection } from '@/features/ledger/application/ledgerOptimisticProjection';
import type { ProtectedHomeMonth } from '@/platform/functions-api/householdQueryContract';
import { setHomeProtectionHint } from '@/platform/read-model/protectedHome';
import { readExpenseStatistics } from '@/platform/reporting/expenseStatisticsReadModel';

const mockQuery = jest.fn();
jest.mock('@/composition/webQueryRuntime', () => ({ getHouseholdQueryClient: () => ({ execute: mockQuery }) }));
jest.mock('@/features/access-household/application/membershipResolutionRecovery', () => ({
  requestAuthoritativeMembershipResolution: jest.fn(),
}));
jest.mock('firebase/firestore', () => ({ ...jest.requireActual('firebase/firestore'), onSnapshot: jest.fn() }));

const startDate = '2026-01-01';
const endDate = '2026-12-31';
const member = { householdId: 'home', principalUid: 'user', memberId: 'member', sessionGeneration: 1, accessMode: 'member' } as const;
const cursor = { nextAfterDate: startDate, nextAfterId: 'last' };
const rangeQuery = 'ledger.get-range-page.v1';

function row(id: string, amount: number, income = false) {
  const digest = createHash('sha256').update(JSON.stringify([['amount', 'cipher-' + id]])).digest('hex');
  // 유형 및 amountInWon 도입 전의 지출도 포함합니다.
  const data = { householdId: 'home', accountingDate: startDate, amount, ...(income ? { transactionType: 'income' } : {}) };
  return { id, digest, data };
}
function expense(id: string, amountInWon: number) {
  const { digest } = row(id, amountInWon);
  return { id, digest, data: { householdId: member.householdId, accountingDate: startDate, amountInWon } };
}
function page(transactions: ProtectedHomeMonth['transactions']) {
  return { kind: 'ready', transactions, scanned: transactions.length, nextAfterDate: null, nextAfterId: null };
}
function stored({ id, data }: ReturnType<typeof row>, cipher = 'cipher-' + id) {
  const { amount: _amount, ...publicFields } = data;
  const fields: Record<string, unknown> = { ...publicFields, privateFieldsV1: { amount: cipher } };
  return { id, ref: { path: 'households/home/ledgerTransactions/' + id }, data: () => fields, get: (k: string) => fields[k] };
}

beforeEach(() => {
  setClientSessionScope(member);
  setHomeProtectionHint(requireClientSessionScope(), true);
  (onSnapshot as jest.Mock).mockReset().mockReturnValue(jest.fn());
  mockQuery.mockReset();
});
afterEach(() => {
  clearClientSessionScope();
  ledgerOptimisticProjection.reset();
});

it('통계의 1년치 보호 지출 1,729건을 기간 요청 한 번에 표시한다', async () => {
  mockQuery.mockResolvedValueOnce(page(Array.from({ length: 1729 }, (_, i) => expense('id-' + i, i))));
  const expenses = await readExpenseStatistics(startDate, endDate);
  expect(expenses).toHaveLength(1729);
  expect(expenses.reduce((sum, e) => sum + e.amount, 0)).toBe(1729 * 1728 / 2);
  expect(mockQuery).toHaveBeenCalledTimes(1);
  expect(mockQuery).toHaveBeenCalledWith(rangeQuery, { startDate, endDate, transactionType: 'expense' }, { householdId: 'home' });
});

it('표시할 거래가 없는 페이지에서도 원본 날짜와 ID로 이어 읽고 중간에 바뀐 응답은 버린다', async () => {
  const first = { ...page([]), ...cursor, scanned: 5000 };
  mockQuery.mockResolvedValueOnce(first).mockResolvedValueOnce(page([expense('later', 800)]));
  await expect(readExpenseStatistics(startDate, endDate)).resolves.toMatchObject([{ id: 'later', amount: 800 }]);
  expect(mockQuery).toHaveBeenLastCalledWith(rangeQuery, {
    startDate, endDate, transactionType: 'expense', afterDate: startDate, afterId: 'last',
  }, { householdId: 'home' });
  mockQuery.mockResolvedValueOnce(first).mockResolvedValueOnce({ kind: 'fallback' });
  await expect(readExpenseStatistics(startDate, endDate)).rejects.toThrow('INVALID_LEDGER_PAGE');
  mockQuery.mockResolvedValueOnce(first).mockResolvedValueOnce(first);
  await expect(readExpenseStatistics(startDate, endDate)).rejects.toThrow('INVALID_LEDGER_CURSOR');
  mockQuery.mockImplementationOnce(async () => { setClientSessionScope(member); return first; });
  await expect(readExpenseStatistics(startDate, endDate)).rejects.toThrow('SESSION_CHANGED');
});

it('통계는 유형 누락이 허용되더라도 원화 금액 누락·기간 외·타 가구·중복 문서를 거부한다', async () => {
  const entry = expense('id', 400);
  mockQuery.mockResolvedValueOnce(page([row('legacy', 400)]));
  await expect(readExpenseStatistics(startDate, endDate)).rejects.toThrow('STATISTICS_SOURCE_INVALID');
  for (const patch of [{ accountingDate: '2025-12-31' }, { householdId: 'other' }, { amountInWon: 0.5 }]) {
    mockQuery.mockResolvedValueOnce(page([{ ...entry, data: { ...entry.data, ...patch } }]));
    await expect(readExpenseStatistics(startDate, endDate)).rejects.toThrow('INVALID_LEDGER_ROW');
  }
  mockQuery.mockResolvedValueOnce({ ...page([entry]), ...cursor }).mockResolvedValueOnce(page([entry]));
  await expect(readExpenseStatistics(startDate, endDate)).rejects.toThrow('STATISTICS_CURSOR_REPEATED');
});

it('통계의 원본 문서 5만 건 제한은 보호 가구에도 적용한다', async () => {
  for (let i = 0; i < 10; i++) {
    mockQuery.mockResolvedValueOnce({ ...page([]), ...cursor, nextAfterId: 'last-' + i, scanned: 5000 });
  }
  await expect(readExpenseStatistics(startDate, endDate)).rejects.toThrow('STATISTICS_PAGE_LIMIT_EXCEEDED');
  expect(mockQuery).toHaveBeenCalledTimes(10);
});

it('권한 거절 시 다른 경로로 재조회하지 않고 현재 세션의 가구원 자격만 다시 확인한다', async () => {
  const denied = { code: 'HOUSEHOLD_FORBIDDEN' };
  mockQuery.mockRejectedValueOnce(denied);
  await expect(readExpenseStatistics(startDate, endDate)).rejects.toBe(denied);
  expect(requestAuthoritativeMembershipResolution).toHaveBeenCalledTimes(1);
  mockQuery.mockImplementationOnce(async () => { clearClientSessionScope(); throw denied; });
  await expect(readExpenseStatistics(startDate, endDate)).rejects.toThrow('SESSION_CHANGED');
  expect(requestAuthoritativeMembershipResolution).toHaveBeenCalledTimes(1);
});

it('연간 지출은 수입을 제외하고 동일한 암호문을 다시 전송하지 않으며 수정·삭제에 따라 수렴한다', async () => {
  const rows = [row('old', 700), ...Array.from({ length: 150 }, (_, i) => row('income-' + i, i, true))];
  const docs = rows.map(item => stored(item));
  mockQuery.mockResolvedValueOnce(page(rows)).mockResolvedValueOnce({ items: [{ amount: 700 }] })
    .mockResolvedValueOnce({ items: [{ amount: 850 }] });
  const next = jest.fn();
  const onError = jest.fn();
  const stop = subscribeToDateRangeExpenses(startDate, endDate, next, { serverFirst: true, onError });
  await new Promise(resolve => setImmediate(resolve));
  expect(mockQuery).toHaveBeenCalledWith(rangeQuery, { startDate, endDate, transactionType: 'all' }, { householdId: 'home' });
  expect(next).toHaveBeenLastCalledWith([expect.objectContaining({ id: 'old', amount: 700 })]);
  const emit = (onSnapshot as jest.Mock).mock.calls[0][2];
  emit({ docs: [], metadata: { fromCache: true } });
  expect(next).toHaveBeenCalledTimes(1);
  async function deliver(current: typeof docs, changes: { doc: typeof docs[number]; type: string }[] = []) {
    const completed = new Promise<void>((resolve, reject) => {
      next.mockImplementationOnce(() => resolve());
      onError.mockImplementationOnce(reject);
    });
    emit({ docs: current, metadata: { fromCache: false }, docChanges: () => changes });
    await completed;
  }
  await deliver(docs);
  expect(mockQuery).toHaveBeenCalledTimes(2);
  expect(mockQuery.mock.calls[1][1].items).toHaveLength(1);
  const changed = stored(rows[0], 'changed');
  await deliver([changed, ...docs.slice(1)], [{ doc: changed, type: 'modified' }]);
  expect(next).toHaveBeenLastCalledWith([expect.objectContaining({ id: 'old', amount: 850 })]);
  await deliver(docs.slice(1), [{ doc: changed, type: 'removed' }]);
  expect(next).toHaveBeenLastCalledWith([]);
  expect(mockQuery).toHaveBeenCalledTimes(3);
  stop();
});

it('연간 수입은 수입만 요청하고 해제된 구독의 응답으로 새 구독을 열지 않는다', async () => {
  const next = jest.fn();
  mockQuery.mockResolvedValueOnce(page([row('income', 250, true)]));
  const stop = subscribeToDateRangeExpenses(startDate, endDate, next, { serverFirst: true, transactionType: 'income' });
  await new Promise(resolve => setImmediate(resolve));
  expect(mockQuery).toHaveBeenCalledWith(rangeQuery, { startDate, endDate, transactionType: 'income' }, { householdId: 'home' });
  expect(next).toHaveBeenLastCalledWith([expect.objectContaining({ id: 'income', amount: 250 })]);
  stop();
  const unused = jest.fn();
  const dispose = subscribeToDateRangeExpenses(startDate, endDate, unused, { serverFirst: true });
  dispose();
  await new Promise(resolve => setImmediate(resolve));
  expect(onSnapshot).toHaveBeenCalledTimes(1);
  expect(unused).not.toHaveBeenCalled();
});
