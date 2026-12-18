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
  onOverview?: (expenses: Expense[]) => void;
} = {}): Promise<Expense[]> {
  if (startDate > endDate) throw new Error('STATISTICS_PERIOD_INVALID');
  const scope = requireClientSessionScope();
  const assertActor = () => {
    const active = getClientSessionScope();
    if (!active || active.principalUid !== scope.principalUid || active.memberId !== scope.memberId
      || active.householdId !== scope.householdId || active.sessionGeneration !== scope.sessionGeneration
      || active.accessMode !== scope.accessMode) throw new Error('STATISTICS_SESSION_CHANGED');
  };
  const assertCurrent = () => {
    assertActor();
    options.assertCurrent?.();
  };
  if (deviceBindings.has(scope) || preparingDevice(scope)) {
    const { readDeviceLedger } = await import('@/features/ledger/application/deviceLedgerRead');
    const range = { startDate, endDate };
    if (!options.onOverview) return readDeviceLedger(scope, 'expense', assertCurrent, range, options.timing);
    let needsDetails = false;
    const overview = await readDeviceLedger(scope, 'expense', assertCurrent, range, options.timing,
      true, () => { needsDetails = true; });
    assertCurrent();
    if (!needsDetails) return overview;
    // 모든 페이지의 금액과 분류를 검증한 시점에 차트를 공개합니다. 편집은 상세가 도착한 후에만 가능합니다.
    options.onOverview(overview);
    // 같은 회원의 토큰이 갱신되어도 이미 받는 상세 암호문은 폐기하지 않습니다.
    // 화면에는 원래 조회가 여전히 유효할 때만 반환하고, 다른 조회는 새로 권한과 해시를 확인합니다.
    const details = await readDeviceLedger(scope, 'expense', assertActor, range);
    assertCurrent();
    return details;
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
