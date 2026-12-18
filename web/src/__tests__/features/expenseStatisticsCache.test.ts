import { loadExpenseStatistics, peekExpenseStatistics, type ExpenseStatisticsQuery } from '@/platform/reporting/expenseStatisticsCache';
import { readExpenseStatistics } from '@/platform/reporting/expenseStatisticsReadModel';
import { getExpenseStatisticsRevision, invalidateExpenseStatistics, notifyExpenseStatisticsMutation } from '@/platform/reporting/expenseStatisticsInvalidation';
import { setClientSessionScope, type ClientSessionScope } from '@/composition/clientSessionScope';
import { resetLoadedClientSessionState } from '@/composition/clientSessionResetRegistry';
import type { Expense } from '@/types/expense';

jest.mock('@/platform/reporting/expenseStatisticsReadModel', () => ({ readExpenseStatistics: jest.fn() }));
const read = jest.mocked(readExpenseStatistics);
const actor: ClientSessionScope = { principalUid: 'uid', memberId: 'member', householdId: 'house', sessionGeneration: 1 };
const row = (id: string, date: string, amount = 10): Expense => ({ id, date, amount, aggregateVersion: 1, merchant: id, category: 'food' });
const query = (overrides: Partial<ExpenseStatisticsQuery> = {}): ExpenseStatisticsQuery => ({
  scope: actor, remoteReadEpoch: 0, revision: getExpenseStatisticsRevision(), startDate: '2025-10-01', endDate: '2026-09-30', ...overrides,
});
function deferred() {
  let resolve!: (expenses: Expense[]) => void;
  const promise = new Promise<Expense[]>(done => { resolve = done; });
  return { promise, resolve };
}
beforeEach(() => {
  jest.useRealTimers();
  read.mockReset();
  setClientSessionScope(actor);
  resetLoadedClientSessionState();
});

it('기간을 바꿔도 검증한 요약을 즉시 나눠 쓰고 완전한 행만 편집용 캐시에 넣는다', async () => {
  const work = deferred();
  const rows = [row('old', '2026-02-01'), row('recent', '2026-09-01')];
  read.mockImplementationOnce((_start, _end, options) => {
    options?.onOverview?.(rows);
    return work.promise;
  });
  const annual = jest.fn();
  const quarter = jest.fn();
  const year = loadExpenseStatistics(query(), true, undefined, annual);
  const short = query({ startDate: '2026-07-01' });
  const recent = loadExpenseStatistics(short, false, undefined, quarter);
  expect(annual).toHaveBeenCalledWith(rows);
  expect(quarter).toHaveBeenCalledWith([rows[1]]);
  expect(peekExpenseStatistics(short)).toBeUndefined();
  const full = rows.map(expense => ({ ...expense, memo: '상세 내역' }));
  work.resolve(full);
  expect(await year).toEqual(full);
  expect(await recent).toEqual([full[1]]);
  expect(peekExpenseStatistics(short)).toEqual([full[1]]);
  expect(read).toHaveBeenCalledTimes(1);
});

it('one completed year supplies exact 3/6-month and contained custom periods with zero further source reads', async () => {
  const rows = [row('winter', '2026-02-01', 0), row('spring', '2026-04-01', 20), row('summer', '2026-07-01', 30)];
  read.mockResolvedValue(rows);
  await loadExpenseStatistics(query());
  const threeMonths = query({ startDate: '2026-07-01' });
  const selected = peekExpenseStatistics(threeMonths);
  expect(selected).toEqual([rows[2]]);
  expect(await loadExpenseStatistics(threeMonths)).toBe(selected);
  expect(peekExpenseStatistics(threeMonths)).toBe(selected);
  expect(await loadExpenseStatistics(query({ startDate: '2026-04-01' }))).toEqual(rows.slice(1));
  expect(await loadExpenseStatistics(query({ startDate: '2026-02-01', endDate: '2026-02-28' }))).toEqual([rows[0]]);
  expect(read).toHaveBeenCalledTimes(1);
});

it('keeps only four period selections per complete source without another read when an older selection is rebuilt', async () => {
  const rows = [row('winter', '2026-02-01'), row('summer', '2026-07-01')];
  read.mockResolvedValue(rows);
  await loadExpenseStatistics(query());
  const periods = [3, 4, 5, 6, 7].map(month => query({ startDate: `2026-0${month}-01` }));
  const selections = periods.map(period => peekExpenseStatistics(period));
  expect(peekExpenseStatistics(periods[1])).toBe(selections[1]);
  const rebuilt = await loadExpenseStatistics(periods[0]);
  expect(rebuilt).not.toBe(selections[0]);
  expect(rebuilt).toEqual([rows[1]]);
  expect(peekExpenseStatistics(periods[0])).toBe(rebuilt);
  expect(read).toHaveBeenCalledTimes(1);
});

it('a period switch joins the covering in-flight year and never publishes an incomplete total', async () => {
  const work = deferred();
  read.mockReturnValue(work.promise);
  const year = loadExpenseStatistics(query());
  const short = query({ startDate: '2026-07-01' });
  const quarter = loadExpenseStatistics(short);
  expect(peekExpenseStatistics(short)).toBeUndefined();
  expect(read).toHaveBeenCalledTimes(1);
  work.resolve([row('earlier', '2026-02-01'), row('now', '2026-09-01')]);
  expect(await year).toHaveLength(2);
  expect(await quarter).toEqual([row('now', '2026-09-01')]);
});

it.each([
  { principalUid: 'other' }, { memberId: 'other' }, { householdId: 'other' },
  { sessionGeneration: 2 }, { accessMode: 'administrator-readonly' as const },
])('does not reuse or reinsert a completed reply after actor dimension changes: %o', async change => {
  const work = deferred();
  read.mockReturnValueOnce(work.promise).mockResolvedValueOnce([row('new', '2026-09-01', 20)]);
  const old = query();
  const first = loadExpenseStatistics(old);
  const assertion = expect(first).rejects.toThrow('STATISTICS_SESSION_CHANGED');
  const nextActor = { ...actor, ...change };
  setClientSessionScope(nextActor);
  const next = query({ scope: nextActor });
  expect(peekExpenseStatistics(next)).toBeUndefined();
  await loadExpenseStatistics(next);
  work.resolve([row('old', '2026-09-01', 999)]);
  await assertion;
  expect(peekExpenseStatistics(next)).toEqual([row('new', '2026-09-01', 20)]);
  expect(peekExpenseStatistics(old)).toBeUndefined();
});

it.each(['reset', 'mutation', 'epoch'] as const)('purges pending ownership on %s so late results cannot refill the cache', async kind => {
  const work = deferred();
  read.mockReturnValueOnce(work.promise).mockResolvedValueOnce([]);
  const first = loadExpenseStatistics(query());
  const assertion = expect(first).rejects.toThrow('STATISTICS_SESSION_CHANGED');
  if (kind === 'reset') resetLoadedClientSessionState();
  if (kind === 'mutation') invalidateExpenseStatistics();
  const next = query({ remoteReadEpoch: kind === 'epoch' ? 1 : 0 });
  await loadExpenseStatistics(next);
  work.resolve([row('stale', '2026-09-01', 999)]);
  await assertion;
  expect(peekExpenseStatistics(next)).toEqual([]);
});

it('retains complete data while revalidating on re-entry/resume, but does not cache failure as empty success', async () => {
  read.mockResolvedValueOnce([row('old', '2026-09-01')]).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([]);
  const year = query();
  await loadExpenseStatistics(year);
  const short = query({ startDate: '2026-07-01' });
  await expect(loadExpenseStatistics(short, true)).rejects.toThrow('offline');
  expect(peekExpenseStatistics(short)).toEqual([row('old', '2026-09-01')]);
  expect(read.mock.calls[1].slice(0, 2)).toEqual(['2025-10-01', '2026-09-30']);
  expect(await loadExpenseStatistics(short, true)).toEqual([]);
  expect(peekExpenseStatistics(year)).toEqual([]);
});

it('verifies unchanged complete data on re-entry without replacing chart input, and renews the same 60-second freshness window', async () => {
  jest.useFakeTimers().setSystemTime(0);
  const original = [row('one', '2026-09-01')];
  read.mockResolvedValueOnce(original).mockImplementation(async () => original.map(expense => ({ ...expense })));
  const first = await loadExpenseStatistics(query());
  jest.setSystemTime(20_000);
  const cached = peekExpenseStatistics(query());
  const verified = await loadExpenseStatistics(query(), true);
  expect(read).toHaveBeenCalledTimes(2);
  expect(verified).toBe(first);
  expect(verified).toBe(cached);
  jest.setSystemTime(79_999);
  expect(await loadExpenseStatistics(query())).toBe(first);
  expect(read).toHaveBeenCalledTimes(2);
  jest.setSystemTime(80_001);
  await loadExpenseStatistics(query());
  expect(read).toHaveBeenCalledTimes(3);
});

it('retains the same selected rows through unchanged revalidation but replaces changed detail fields', async () => {
  const original = [row('winter', '2026-02-01'), row('one', '2026-09-01')];
  read.mockResolvedValueOnce(original)
    .mockResolvedValueOnce(original.map(expense => ({ ...expense })))
    .mockResolvedValueOnce([original[0], { ...original[1], memo: '서버에서 수정한 메모' }]);
  await loadExpenseStatistics(query());
  const short = query({ startDate: '2026-07-01' });
  const selected = peekExpenseStatistics(short);
  expect(await loadExpenseStatistics(short, true)).toBe(selected);
  expect(peekExpenseStatistics(short)).toBe(selected);
  const updated = await loadExpenseStatistics(short, true);
  expect(updated).not.toBe(selected);
  expect(updated).toEqual([{ ...original[1], memo: '서버에서 수정한 메모' }]);
  expect(peekExpenseStatistics(short)).toBe(updated);
  expect(read).toHaveBeenCalledTimes(3);
});

it('drops selected views after a confirmed local edit so the next period shows the authoritative category and memo', async () => {
  const original = [row('winter', '2026-02-01'), row('one', '2026-09-01')];
  read.mockResolvedValue(original);
  await loadExpenseStatistics(query());
  const selected = peekExpenseStatistics(query({ startDate: '2026-07-01' }));
  notifyExpenseStatisticsMutation(actor, actor.householdId, {
    transactionId: 'one', expectedVersion: 1,
    transaction: {
      transactionId: 'one', householdId: actor.householdId, aggregateVersion: 2,
      lifecycleState: 'active', transactionType: 'expense', merchant: 'one', amountInWon: 10,
      accountingDate: '2026-09-01', localTime: '12:00', categoryId: 'custom', memo: '수정한 메모',
      cardType: 'manual', cardDisplay: '수동', creatorMemberId: actor.memberId,
    },
  });
  const updated = await loadExpenseStatistics(query({ startDate: '2026-07-01' }));
  expect(updated).not.toBe(selected);
  expect(updated).toEqual([{ ...original[1], aggregateVersion: 2, category: 'custom', memo: '수정한 메모' }]);
  expect(read).toHaveBeenCalledTimes(1);
});

it.each([
  { amount: 21 }, { aggregateVersion: 2 }, { category: 'custom' }, { memo: '수정한 메모' },
  { merchant: '새 가게' }, { tags: ['여행'] }, { cardEvidence: '수집한 카드 정보' },
  { cardLastFour: '삼성(1840)' }, { splitOriginalId: 'split-original' },
  { mergeLeafIds: ['leaf-a', 'leaf-b'] },
  { mergedFrom: [{ merchant: '원래 가게', amount: 10, category: 'food', memo: '합치기 원본' }] },
] satisfies Partial<Expense>[])('replaces verified data when a chart or detail field changes: %o', async change => {
  const original = [row('one', '2026-09-01')];
  const refreshed = [{ ...original[0], ...change }];
  read.mockResolvedValueOnce(original).mockResolvedValueOnce(refreshed);
  const first = await loadExpenseStatistics(query());
  const verified = await loadExpenseStatistics(query(), true);
  expect(verified).not.toBe(first);
  expect(verified).toEqual(refreshed);
  expect(peekExpenseStatistics(query())).toEqual(refreshed);
});

it('retains equivalent details, then updates the selected period on a nested tag change or optional field removal', async () => {
  const original = {
    ...row('one', '2026-09-01'), tags: ['여행'], cardEvidence: '최초 표시',
    mergedFrom: [{ merchant: '원래 가게', amount: 10, category: 'food', tags: ['출장'] }],
  };
  const changed = { ...original, mergedFrom: [{ ...original.mergedFrom[0], tags: ['식사'] }] };
  const removed: Expense = { ...changed };
  delete removed.cardEvidence;
  const winter = row('winter', '2026-02-01');
  read.mockResolvedValueOnce([winter, original])
    .mockResolvedValueOnce([winter, { ...original, tags: ['여행'], mergedFrom: [{ ...original.mergedFrom[0], tags: ['출장'] }] }])
    .mockResolvedValueOnce([winter, changed])
    .mockResolvedValueOnce([winter, removed]);
  await loadExpenseStatistics(query());
  const short = query({ startDate: '2026-07-01' });
  const selected = peekExpenseStatistics(short);
  expect(await loadExpenseStatistics(short, true)).toBe(selected);
  expect(await loadExpenseStatistics(short, true)).toEqual([changed]);
  expect(await loadExpenseStatistics(short, true)).toStrictEqual([removed]);
  expect(peekExpenseStatistics(short)).toStrictEqual([removed]);
});

it('refreshes an expired covering range and keeps a different custom range bounded', async () => {
  jest.useFakeTimers().setSystemTime(0);
  read.mockResolvedValue([]);
  await loadExpenseStatistics(query());
  jest.setSystemTime(60_001);
  await loadExpenseStatistics(query({ startDate: '2026-07-01' }));
  expect(read).toHaveBeenCalledTimes(2);
  expect(read.mock.calls[1].slice(0, 2)).toEqual(['2025-10-01', '2026-09-30']);
  await loadExpenseStatistics(query({ startDate: '2024-01-01', endDate: '2024-03-31' }));
  expect(read.mock.calls[2].slice(0, 2)).toEqual(['2024-01-01', '2024-03-31']);
  jest.useRealTimers();
});

it('a late overlapping custom range cannot replace the newer completed source', async () => {
  const older = deferred();
  const newer = deferred();
  read.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
  const january = query({ startDate: '2026-01-01', endDate: '2026-06-30' });
  const april = query({ startDate: '2026-04-01', endDate: '2026-09-30' });
  const first = loadExpenseStatistics(january);
  const rejected = expect(first).rejects.toThrow('STATISTICS_SESSION_CHANGED');
  const second = loadExpenseStatistics(april);
  newer.resolve([row('current', '2026-05-01', 20)]);
  await second;
  older.resolve([row('old', '2026-05-01', 999)]);
  await rejected;
  expect(peekExpenseStatistics(april)).toEqual([row('current', '2026-05-01', 20)]);
  expect(peekExpenseStatistics(january)).toBeUndefined();
});

it('a cached period switch joins an ongoing resume refresh and receives its latest values', async () => {
  const refresh = deferred();
  read.mockResolvedValueOnce([row('old', '2026-09-01', 10)]).mockReturnValueOnce(refresh.promise);
  await loadExpenseStatistics(query());
  const pendingYear = loadExpenseStatistics(query(), true);
  const short = query({ startDate: '2026-07-01' });
  expect(peekExpenseStatistics(short)).toEqual([row('old', '2026-09-01', 10)]);
  let settled = false;
  const pendingShort = loadExpenseStatistics(short).then(result => { settled = true; return result; });
  await Promise.resolve();
  expect(settled).toBe(false);
  refresh.resolve([row('new', '2026-09-01', 20)]);
  await pendingYear;
  expect(await pendingShort).toEqual([row('new', '2026-09-01', 20)]);
  expect(read).toHaveBeenCalledTimes(2);
});
