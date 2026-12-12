import { collection, db, orderBy, where } from '@/platform/read-model/firestoreServerReadModel';
import { readStatisticsPages } from './readStatisticsPages';
import { getClientSessionScope, requireClientSessionScope } from '@/composition/clientSessionScope';
import { mapExpenseReadData } from '@/features/ledger/application/ledgerExpenseMapping';
import { isVisibleLedgerReadDocument } from '@/features/ledger/application/ledgerReadVisibility';
import { requestMembershipResolution } from '@/features/access-household/application/membershipResolutionRecovery';
import { requestRemoteSessionRecovery } from '@/platform/functions-api/firebaseCallableRecovery';
import type { Expense } from '@/types/expense';

/** A total is published only after the last page for the captured session. */
export async function readExpenseStatistics(startDate: string, endDate: string, options: { assertCurrent?: () => void } = {}): Promise<Expense[]> {
  if (startDate > endDate) throw new Error('STATISTICS_PERIOD_INVALID');
  const scope = { ...requireClientSessionScope() };
  const assertCurrent = () => {
    const active = getClientSessionScope();
    if (!active || active.principalUid !== scope.principalUid || active.memberId !== scope.memberId
      || active.householdId !== scope.householdId || active.sessionGeneration !== scope.sessionGeneration
      || active.accessMode !== scope.accessMode) throw new Error('STATISTICS_SESSION_CHANGED');
    options.assertCurrent?.();
  };
  const expenses: Expense[] = [];
  await readStatisticsPages(
    collection(db, 'households', scope.householdId, 'ledgerTransactions'),
    [where('householdId', '==', scope.householdId), where('accountingDate', '>=', startDate),
      where('accountingDate', '<=', endDate), orderBy('accountingDate', 'asc')],
    assertCurrent,
    document => {
      const data = document.data();
      if (!isVisibleLedgerReadDocument(data) || (data.transactionType ?? 'expense') !== 'expense') return;
      if (!Number.isSafeInteger(data.amountInWon) || typeof data.accountingDate !== 'string'
        || data.accountingDate < startDate || data.accountingDate > endDate) {
        throw new Error('STATISTICS_SOURCE_INVALID');
      }
      expenses.push(mapExpenseReadData(document.id, data));
    },
    error => {
      if (!requestMembershipResolution(error)) requestRemoteSessionRecovery();
    },
  );
  assertCurrent();
  return expenses;
}
