import { getSeoulLocalTime } from '@/lib/utils/date';
import { normalizeExpenseTags } from '@/lib/utils/expenseTags';
import { requireClientSessionScope } from '@/composition/clientSessionScope';
import type { Expense, MergedExpenseInfo, TransactionType } from '@/types/expense';
import type { LedgerSplitItem as SplitItem } from '@/features/ledger/application/ledgerCommands';
import { ledgerOptimisticProjection } from '@/features/ledger/application/ledgerOptimisticProjection';
import {
  ledgerMergedTransactionId,
  type LedgerTransactionCommandResult,
} from '@/platform/functions-api/householdCommandContract';
import { createHouseholdCommandId } from '@/platform/functions-api/householdCommandClient';
import { mapCommandTransaction } from '@/features/ledger/application/ledgerExpenseMapping';
import {
  DEFAULT_TRANSACTION_TYPE,
  getHouseholdId,
  getSplitGroupExpenses,
  readItemSplitVersions,
} from '@/features/ledger/application/ledgerExpenseReads';

export { mapDocToExpense, resolveExpenseCardDisplay } from '@/features/ledger/application/ledgerExpenseMapping';
export {
  getExpenseForEdit,
  getSplitGroupExpenses,
  readMonthlyTransactionsForPrefetch,
  subscribeToDateRangeExpenses,
  subscribeToExpenseProjection,
  subscribeToMonthlyTransactions,
} from '@/features/ledger/application/ledgerExpenseReads';
export {
  closeExpenseSearchWindow,
  ExpenseSearchFailure,
  prepareExpenseSearchWindow,
  searchExpenses,
} from '@/features/ledger/application/ledgerExpenseSearch';
export { createExpenseSearchMatcher, expenseMatchesSearch } from '@/features/ledger/domain/expenseSearchMatcher';
export type { SplitItem };

async function loadLedgerCommands() {
  return (await import('@/features/ledger/application/ledgerCommands')).ledgerCommands;
}

function deterministicLedgerTransactionId(commandId: string): string {
  const bytes = new TextEncoder().encode(commandId);
  let binary = '';
  bytes.forEach((byte) => {
    binary += String.fromCharCode(byte);
  });
  const encoded = globalThis.btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
  return `ledger-${encoded.slice(0, 80)}`;
}

/**
 * 지출 추가
 */
export async function addExpense(
  expense: Omit<Expense, 'id' | 'aggregateVersion'>
): Promise<string> {
  const scope = requireClientSessionScope();
  const transaction = {
    ...expense,
    ...(expense.tags === undefined ? {} : { tags: normalizeExpenseTags(expense.tags) }),
    transactionType: expense.transactionType || DEFAULT_TRANSACTION_TYPE,
  };
  const commandId = createHouseholdCommandId('ledger-record');
  const optimistic: Expense = {
    ...transaction,
    id: deterministicLedgerTransactionId(commandId),
    aggregateVersion: 1,
  };
  const mutationId = ledgerOptimisticProjection.beginCreate(optimistic, scope.householdId);
  try {
    const ledgerCommands = await loadLedgerCommands();
    const confirmed = await ledgerCommands.record(getHouseholdId(scope), transaction, commandId);
    ledgerOptimisticProjection.commitCreate(mutationId, mapCommandTransaction(confirmed));
    return confirmed.transactionId;
  } catch (error) {
    ledgerOptimisticProjection.rollback(mutationId);
    throw error;
  }
}

/**
 * 지출 수정
 */
export async function updateExpense(
  id: string,
  data: Partial<Expense>,
  expectedVersion: number,
  rememberForNextTime = false
): Promise<void> {
  const { tags, ...changes } = data;
  const normalized = {
    ...changes,
    ...(tags === undefined ? {} : { tags: normalizeExpenseTags(tags) }),
  };
  return updateExpenseWithCommand(id, normalized, (commands, householdId) =>
    commands.update(householdId, id, expectedVersion, normalized, rememberForNextTime));
}

/** 일반 편집과 카테고리 편집은 같은 낙관적 변경·확정·실패 복구 경계를 사용합니다. */
async function updateExpenseWithCommand(
  id: string,
  patch: Partial<Expense>,
  execute: (
    commands: Awaited<ReturnType<typeof loadLedgerCommands>>,
    householdId: string
  ) => Promise<LedgerTransactionCommandResult>
): Promise<void> {
  const scope = requireClientSessionScope();
  const current = ledgerOptimisticProjection.current(id, scope.householdId);
  const mutationId = ledgerOptimisticProjection.beginUpdate(id, patch, scope.householdId);
  try {
    const ledgerCommands = await loadLedgerCommands();
    const updated = await execute(ledgerCommands, getHouseholdId(scope));
    ledgerOptimisticProjection.commitUpdate(mutationId, mapCommandTransaction(updated, current));
  } catch (error) {
    ledgerOptimisticProjection.rollback(mutationId);
    throw error;
  }
}

/**
 * 지출 삭제
 */
export async function deleteExpense(id: string, expectedVersion: number): Promise<void> {
  const scope = requireClientSessionScope();
  const mutationId = ledgerOptimisticProjection.beginDelete(id, scope.householdId);
  try {
    const ledgerCommands = await loadLedgerCommands();
    await ledgerCommands.delete(getHouseholdId(scope), id, expectedVersion);
    ledgerOptimisticProjection.commitDelete(mutationId);
  } catch (error) {
    ledgerOptimisticProjection.rollback(mutationId);
    throw error;
  }
}

/**
 * 지출의 카테고리 업데이트
 */
export async function updateExpenseCategory(
  id: string,
  category: string,
  expectedVersion: number
): Promise<void> {
  return updateExpenseWithCommand(id, { category }, (commands, householdId) =>
    commands.changeCategory(householdId, id, category, expectedVersion));
}

/**
 * 수동 지출 추가
 */
export async function addManualExpense(
  merchant: string,
  amount: number,
  category: string,
  date: string,
  memo?: string,
  transactionType: TransactionType = DEFAULT_TRANSACTION_TYPE,
  tags?: string[]
): Promise<string> {
  const time = getSeoulLocalTime();

  return addExpense({
    date,
    time,
    merchant,
    amount,
    transactionType,
    category,
    cardType: 'manual',
    cardLastFour: '수동',
    memo: memo || '',
    ...(transactionType === 'expense' && tags !== undefined ? { tags: normalizeExpenseTags(tags) } : {}),
  });
}

export async function addManualMonthlySplit(
  merchant: string,
  amount: number,
  category: string,
  date: string,
  months: number,
  memo?: string,
  tags?: string[]
): Promise<string[]> {
  const scope = requireClientSessionScope();
  const ledgerCommands = await loadLedgerCommands();
  const result = await ledgerCommands.recordMonthlySplit(getHouseholdId(scope), {
    merchant,
    amountInWon: amount,
    categoryId: category,
    accountingDate: date,
    ...(memo !== undefined ? { memo } : {}),
    ...(tags !== undefined ? { tags: normalizeExpenseTags(tags) } : {}),
    months,
  });
  return result.transactionIds;
}

export async function splitExpense(
  originalExpense: Expense,
  splits: SplitItem[]
): Promise<string[]> {
  const scope = requireClientSessionScope();
  const ledgerCommands = await loadLedgerCommands();
  return ledgerCommands.split(
    getHouseholdId(scope),
    originalExpense.id,
    originalExpense.aggregateVersion,
    splits
  );
}

export async function splitExpenseMonthly(
  expense: Expense,
  months: number
): Promise<string[]> {
  const scope = requireClientSessionScope();
  const ledgerCommands = await loadLedgerCommands();
  const result = await ledgerCommands.splitExistingMonthly(
    getHouseholdId(scope),
    expense.id,
    expense.aggregateVersion,
    months
  );
  return result.transactionIds;
}

/**
 * 지출 합치기
 * 소스 지출을 타겟 지출에 합침 (타겟의 가맹점명, 카테고리 유지)
 * 원본 정보를 저장하여 되돌리기 가능
 */
export async function mergeExpenses(
  targetExpense: Expense,
  sourceExpense: Expense
): Promise<string> {
  const scope = requireClientSessionScope();
  const { householdId } = scope;
  const commandId = createHouseholdCommandId('ledger-merge');
  const mergedTransactionId = ledgerMergedTransactionId(commandId);
  const leafIds = [
    ...(targetExpense.mergeLeafIds ?? [targetExpense.id]),
    ...(sourceExpense.mergeLeafIds ?? [sourceExpense.id]),
  ];
  const mergedExpense: Expense = {
    ...targetExpense,
    id: mergedTransactionId,
    aggregateVersion: 1,
    amount: targetExpense.amount + sourceExpense.amount,
    ...(targetExpense.tags === undefined && sourceExpense.tags === undefined ? {} : {
      tags: normalizeExpenseTags([...(targetExpense.tags ?? []), ...(sourceExpense.tags ?? [])]),
    }),
    mergeLeafIds: leafIds,
    mergedFrom: mergeRestorationDetails(targetExpense, sourceExpense),
  };

  const mutationIds: string[] = [];
  try {
    mutationIds.push(
      ledgerOptimisticProjection.beginDelete(targetExpense.id, householdId)
    );
    mutationIds.push(
      ledgerOptimisticProjection.beginDelete(sourceExpense.id, householdId)
    );
    mutationIds.push(
      ledgerOptimisticProjection.beginCreate(mergedExpense, householdId)
    );

    const ledgerCommands = await loadLedgerCommands();
    const result = await ledgerCommands.merge(
      getHouseholdId(scope),
      targetExpense.id,
      targetExpense.aggregateVersion,
      sourceExpense.id,
      sourceExpense.aggregateVersion,
      commandId
    );
    if (result.transactionId !== mergedTransactionId) {
      throw new Error('LEDGER_MERGED_TRANSACTION_ID_MISMATCH');
    }
    ledgerOptimisticProjection.commitDelete(mutationIds[0]);
    ledgerOptimisticProjection.commitDelete(mutationIds[1]);
    ledgerOptimisticProjection.commitCreate(mutationIds[2], mergedExpense);
    return mergedTransactionId;
  } catch (error) {
    mutationIds.forEach((mutationId) => {
      ledgerOptimisticProjection.rollback(mutationId);
    });
    throw error;
  }
}

function mergeRestorationDetails(
  targetExpense: Expense,
  sourceExpense: Expense
): MergedExpenseInfo[] | undefined {
  const detailsFor = (expense: Expense): MergedExpenseInfo[] | undefined => {
    if (expense.mergeLeafIds && expense.mergeLeafIds.length > 0) {
      return expense.mergedFrom?.length === expense.mergeLeafIds.length
        ? expense.mergedFrom.map((item) => ({ ...item }))
        : undefined;
    }
    if (expense.mergedFrom && expense.mergedFrom.length > 0) {
      return expense.mergedFrom.map((item) => ({ ...item }));
    }
    return [{
      merchant: expense.merchant,
      amount: expense.amount,
      category: expense.category,
      ...(expense.memo === undefined ? {} : { memo: expense.memo }),
      ...(expense.tags === undefined ? {} : { tags: [...expense.tags] }),
    }];
  };

  const targetDetails = detailsFor(targetExpense);
  const sourceDetails = detailsFor(sourceExpense);
  return targetDetails === undefined || sourceDetails === undefined
    ? undefined
    : [...targetDetails, ...sourceDetails];
}

/**
 * 합쳐진 지출 되돌리기
 * 원본 지출들을 다시 생성하고 합쳐진 지출 삭제
 */
export async function unmergeExpense(expense: Expense): Promise<string[]> {
  if (
    (!expense.mergeLeafIds || expense.mergeLeafIds.length === 0)
    && (!expense.mergedFrom || expense.mergedFrom.length === 0)
  ) {
    return [];
  }
  const scope = requireClientSessionScope();
  const ledgerCommands = await loadLedgerCommands();
  return ledgerCommands.unmerge(getHouseholdId(scope), expense.id, expense.aggregateVersion);
}

export async function restoreItemSplit(expense: Expense): Promise<void> {
  const sourceId = expense.derivedFromTransactionId;
  if (!sourceId) throw new Error('항목 분할 원본을 찾을 수 없습니다.');
  const scope = requireClientSessionScope();
  const versions = await readItemSplitVersions(scope.householdId, sourceId);
  versions[expense.id] = expense.aggregateVersion;
  const commands = await loadLedgerCommands();
  await commands.restoreItemSplit(getHouseholdId(scope), sourceId, versions);
}

function expectedVersionsOf(expenses: readonly Expense[]): Record<string, number> {
  return Object.fromEntries(
    expenses.map((expense) => [expense.id, expense.aggregateVersion])
  );
}

export async function cancelSplitGroup(
  splitGroupId: string,
  groupSnapshot?: readonly Expense[]
): Promise<void> {
  const scope = requireClientSessionScope();
  const snapshot = groupSnapshot ?? await getSplitGroupExpenses(splitGroupId);
  const ledgerCommands = await loadLedgerCommands();
  await ledgerCommands.cancelMonthlySplit(
    getHouseholdId(scope),
    splitGroupId,
    expectedVersionsOf(snapshot)
  );
}

/**
 * 월별 분할 그룹 개월 수 수정
 * 기존 그룹 삭제 후 새로운 개월 수로 재생성
 */
export async function updateSplitGroup(
  splitGroupId: string,
  newMonths: number,
  groupSnapshot?: readonly Expense[]
): Promise<string> {
  const scope = requireClientSessionScope();
  const snapshot = groupSnapshot ?? await getSplitGroupExpenses(splitGroupId);
  const ledgerCommands = await loadLedgerCommands();
  return ledgerCommands.reconfigureMonthlySplit(
    getHouseholdId(scope),
    splitGroupId,
    newMonths,
    expectedVersionsOf(snapshot)
  );
}
