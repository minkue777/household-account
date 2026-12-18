import { getClientSessionScope, type ClientSessionScope } from '@/composition/clientSessionScope';
import { registerClientSessionReset } from '@/composition/clientSessionResetRegistry';
import { normalizeStoredCategoryId } from '@/lib/categoryCompatibility';
import type { Expense } from '@/types/expense';
import { readExpenseStatistics } from './expenseStatisticsReadModel';
import type { LedgerReadTiming } from '@/platform/performance/ledgerReadTiming';
import { expenseStatisticsActorKey, getExpenseStatisticsRevision, invalidateExpenseStatistics, subscribeExpenseStatisticsInvalidation, type ExpenseStatisticsMutation } from './expenseStatisticsInvalidation';

const MAX_AGE_MS = 60_000;
const MAX_COMPLETED_RANGES = 4;
const MAX_PERIOD_SELECTIONS = 4;
export interface ExpenseStatisticsQuery {
  scope: ClientSessionScope;
  remoteReadEpoch: number;
  revision: number;
  startDate: string;
  endDate: string;
}
interface CompletedRange {
  identity: string;
  startDate: string;
  endDate: string;
  expenses: Expense[];
  receivedAt: number;
  selections: Map<string, Expense[]>;
}
interface PendingRange {
  identity: string;
  startDate: string;
  endDate: string;
  obsolete: boolean;
  promise: Promise<CompletedRange>;
  overview?: Expense[];
  listeners: Set<(expenses: Expense[]) => void>;
}
let completed: CompletedRange[] = [];
const pending = new Set<PendingRange>();
let generation = 0;
let activeIdentity: string | undefined;
let activeQuery: ExpenseStatisticsQuery | undefined;

function identity(query: ExpenseStatisticsQuery): string {
  return JSON.stringify([expenseStatisticsActorKey(query.scope), query.remoteReadEpoch, query.revision]);
}
function current(query: ExpenseStatisticsQuery): boolean {
  return expenseStatisticsActorKey(query.scope) === expenseStatisticsActorKey(getClientSessionScope())
    && query.revision === getExpenseStatisticsRevision();
}
function covers(range: { startDate: string; endDate: string }, query: ExpenseStatisticsQuery): boolean {
  return range.startDate <= query.startDate && range.endDate >= query.endDate;
}
function overlaps(left: { startDate: string; endDate: string }, right: { startDate: string; endDate: string }): boolean {
  return left.startDate <= right.endDate && left.endDate >= right.startDate;
}
function select(range: CompletedRange, query: ExpenseStatisticsQuery): Expense[] {
  const { expenses, selections } = range;
  // The read model already checked the bounds of every row in the complete source.
  if (query.startDate === range.startDate && query.endDate === range.endDate) return expenses;
  const key = `${query.startDate}/${query.endDate}`;
  const selected = selections.get(key);
  if (selected) return selected;
  const inPeriod = (expense: Expense) => expense.date >= query.startDate && expense.date <= query.endDate;
  if (expenses.every(inPeriod)) return expenses;
  const result = expenses.filter(inPeriod);
  // Peek and the completed load must give charts the same input for one period.
  // These small views share rows with their complete source and expire with it.
  selections.set(key, result);
  if (selections.size > MAX_PERIOD_SELECTIONS) selections.delete(selections.keys().next().value!);
  return result;
}
function sameExpense(left: Expense, right: Expense): boolean {
  if (left === right) return true;
  const fields = Object.keys(left) as (keyof Expense)[];
  const rightFields = Object.keys(right);
  return fields.length === rightFields.length && fields.every((field, index) => {
    if (field !== rightFields[index]) return false;
    const a = left[field];
    const b = right[field];
    // Only structured details (tags, merged originals, etc.) need a deep comparison.
    return a === b || (typeof a === 'object' && typeof b === 'object' && JSON.stringify(a) === JSON.stringify(b));
  });
}
function findCompleted(query: ExpenseStatisticsQuery): CompletedRange | undefined {
  if (!current(query)) return undefined;
  return completed.find(range => range.identity === identity(query) && covers(range, query));
}

/** Only a fully completed, identical actor/revision range is eligible for immediate display. */
export function peekExpenseStatistics(query: ExpenseStatisticsQuery): Expense[] | undefined {
  const cached = findCompleted(query);
  return cached ? select(cached, query) : undefined;
}

export async function loadExpenseStatistics(query: ExpenseStatisticsQuery, force = false, timing?: LedgerReadTiming,
  onOverview?: (expenses: Expense[]) => void): Promise<Expense[]> {
  if (!current(query)) throw new Error('STATISTICS_SESSION_CHANGED');
  const key = identity(query);
  if (activeIdentity !== key) {
    generation += 1;
    completed = [];
    pending.clear();
    activeIdentity = key;
    activeQuery = query;
  }
  const cached = findCompleted(query);
  const existing = Array.from(pending).find(range => !range.obsolete && range.identity === key && covers(range, query));
  if (existing) {
    if (onOverview && !cached) {
      const notify = (rows: Expense[]) => onOverview(rows.filter(e => e.date >= query.startDate && e.date <= query.endDate));
      if (existing.overview) notify(existing.overview);
      else existing.listeners.add(notify);
    }
    return select(await existing.promise, query);
  }
  if (!force && cached && Date.now() - cached.receivedAt < MAX_AGE_MS) return select(cached, query);

  // Refresh the covering source, retaining instant 3/6/12-month reuse after resume.
  const startDate = cached?.startDate ?? query.startDate;
  const endDate = cached?.endDate ?? query.endDate;
  // A newer overlapping query owns the source. A late older range must not evict it.
  for (const range of Array.from(pending)) {
    if (range.identity === key && overlaps(range, { startDate, endDate })) range.obsolete = true;
  }
  const capturedGeneration = generation;
  const request = { identity: key, startDate, endDate, obsolete: false, listeners: new Set() } as PendingRange;
  const assertCurrent = () => {
    if (request.obsolete || capturedGeneration !== generation || !current(query)) throw new Error('STATISTICS_SESSION_CHANGED');
  };
  if (onOverview && !cached) request.listeners.add(onOverview);
  request.promise = readExpenseStatistics(startDate, endDate, { assertCurrent, timing,
    onOverview: request.listeners.size ? expenses => {
      assertCurrent();
      request.overview = expenses;
      request.listeners.forEach(notify => notify(expenses));
      request.listeners.clear();
    } : undefined,
  }).then(expenses => {
    assertCurrent();
    // A successful verification still renews freshness. Reuse identical complete
    // data so charts do not restart their animation just because the read finished.
    const verifiedExpenses = cached && cached.expenses.length === expenses.length
      && expenses.every((expense, index) => sameExpense(expense, cached.expenses[index]))
      ? cached.expenses : expenses;
    // Replace overlapping sources so a refreshed subset cannot leave a newer-looking stale total.
    completed = completed.filter(range => range.identity !== key || range.endDate < startDate || range.startDate > endDate);
    const range: CompletedRange = {
      identity: key, startDate, endDate, expenses: verifiedExpenses, receivedAt: Date.now(),
      selections: cached && verifiedExpenses === cached.expenses ? cached.selections : new Map(),
    };
    completed.unshift(range);
    completed = completed.slice(0, MAX_COMPLETED_RANGES);
    return range;
  }).finally(() => { pending.delete(request); });
  pending.add(request);
  return select(await request.promise, query);
}

function applyConfirmedUpdate(mutation: ExpenseStatisticsMutation): boolean {
  // Never replace a pending re-entry/resume verification with an older completed source.
  if (pending.size > 0 || completed.length === 0 || !activeQuery
    || activeQuery.revision !== getExpenseStatisticsRevision() - 1
    || activeIdentity !== identity(activeQuery)
    || expenseStatisticsActorKey(activeQuery.scope) !== expenseStatisticsActorKey(mutation.scope)) return false;
  const { transaction, transactionId, expectedVersion } = mutation;
  if (!transaction || transaction.transactionId !== transactionId
    || transaction.householdId !== activeQuery.scope.householdId
    || transaction.lifecycleState !== 'active' || transaction.transactionType !== 'expense'
    || !Number.isSafeInteger(expectedVersion) || expectedVersion < 1
    || !Number.isSafeInteger(transaction.aggregateVersion) || transaction.aggregateVersion !== expectedVersion + 1
    || typeof transaction.memo !== 'string' || typeof transaction.categoryId !== 'string'
    || transaction.categoryId.trim() === '') return false;

  // Every retained source must prove it contains the exact predecessor. Missing rows,
  // disjoint ranges and version gaps conservatively retain the full invalidation path.
  for (const range of completed) {
    const matches = range.expenses.filter(expense => expense.id === transactionId);
    const previous = matches[0];
    if (range.identity !== activeIdentity || matches.length !== 1
      || previous.aggregateVersion !== expectedVersion
      || previous.date !== transaction.accountingDate || previous.amount !== transaction.amountInWon
      || previous.merchant !== transaction.merchant
      || (previous.transactionType ?? 'expense') !== transaction.transactionType) return false;
  }

  activeQuery = { ...activeQuery, revision: getExpenseStatisticsRevision() };
  activeIdentity = identity(activeQuery);
  completed = completed.map(range => ({
    ...range,
    identity: activeIdentity!,
    selections: new Map(),
    expenses: range.expenses.map(expense => expense.id === transactionId ? {
      ...expense,
      memo: transaction.memo,
      category: normalizeStoredCategoryId(transaction.categoryId),
      aggregateVersion: transaction.aggregateVersion,
    } : expense),
  }));
  return true;
}

subscribeExpenseStatisticsInvalidation(mutation => {
  generation += 1;
  if (mutation && applyConfirmedUpdate(mutation)) return;
  activeIdentity = undefined;
  activeQuery = undefined;
  completed = [];
  pending.clear();
});
registerClientSessionReset(invalidateExpenseStatistics);
