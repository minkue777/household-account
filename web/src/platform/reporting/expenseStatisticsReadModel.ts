import { collection, db, orderBy, where } from '@/platform/read-model/firestoreServerReadModel';
import { readStatisticsPages } from './readStatisticsPages';
import { getClientSessionScope, requireClientSessionScope } from '@/composition/clientSessionScope';
import { mapExpenseReadData } from '@/features/ledger/application/ledgerExpenseMapping';
import { readProtectedLedgerRange } from '@/features/ledger/application/ledgerRangeRead';
import { deviceBindings, preparingDevice } from '@/platform/privacy/deviceBinding';
import { isVisibleLedgerReadDocument } from '@/features/ledger/application/ledgerReadVisibility';
import { requestMembershipResolution } from '@/features/access-household/application/membershipResolutionRecovery';
import { requestRemoteSessionRecovery } from '@/platform/functions-api/firebaseCallableRecovery';
import type { Expense } from '@/types/expense';
import type { LedgerReadTiming } from '@/platform/performance/ledgerReadTiming';

/** A total is published only after the last page for the captured session. */
export async function readExpenseStatistics(startDate: string, endDate: string, options: {
  assertCurrent?: () => void; timing?: LedgerReadTiming;
} = {}): Promise<Expense[]> {
  if (startDate > endDate) throw new Error('STATISTICS_PERIOD_INVALID');
  const scope = requireClientSessionScope();
  const assertCurrent = () => {
    const active = getClientSessionScope();
    if (!active || active.principalUid !== scope.principalUid || active.memberId !== scope.memberId
      || active.householdId !== scope.householdId || active.sessionGeneration !== scope.sessionGeneration
      || active.accessMode !== scope.accessMode) throw new Error('STATISTICS_SESSION_CHANGED');
    options.assertCurrent?.();
  };
  if (deviceBindings.has(scope) || preparingDevice(scope)) {
    const { readDeviceLedger } = await import('@/features/ledger/application/deviceLedgerRead');
    return readDeviceLedger(scope, 'expense', assertCurrent, { startDate, endDate }, options.timing);
  }
  const expenses: Expense[] = [];
  const add = (id: string, data: Record<string, unknown>) => {
    if (!isVisibleLedgerReadDocument(data) || (data.transactionType ?? 'expense') !== 'expense') return;
    if (!Number.isSafeInteger(data.amountInWon) || typeof data.accountingDate !== 'string'
      || data.accountingDate < startDate || data.accountingDate > endDate) {
      throw new Error('STATISTICS_SOURCE_INVALID');
    }
    expenses.push(mapExpenseReadData(id, data));
  };
  const protectedRead = readProtectedLedgerRange(scope, startDate, endDate, 'expense', assertCurrent, options.timing);
  if (protectedRead) {
    const rows = await protectedRead;
    assertCurrent();
    if (rows) {
      for (const row of rows) add(row.id, row.data);
      return expenses;
    }
  }
  if (options.timing) options.timing.source = 'firestore';
  await readStatisticsPages(
    collection(db, 'households', scope.householdId, 'ledgerTransactions'),
    [where('householdId', '==', scope.householdId), where('accountingDate', '>=', startDate),
      where('accountingDate', '<=', endDate), orderBy('accountingDate', 'asc')],
    assertCurrent,
    document => add(document.id, document.data()),
    error => {
      if (!requestMembershipResolution(error)) requestRemoteSessionRecovery();
    },
    options.timing,
  );
  assertCurrent();
  return expenses;
}
