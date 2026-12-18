import { getClientSessionScope, type ClientSessionScope } from '@/composition/clientSessionScope';
import { requestAuthoritativeMembershipResolution } from '@/features/access-household/application/membershipResolutionRecovery';
import { requestRemoteSessionRecovery } from '@/platform/functions-api/firebaseCallableRecovery';
import type { ProtectedHomeMonth } from '@/platform/functions-api/householdQueryContract';
import { getMemberProtectionHint } from '@/platform/read-model/protectedHome';
import { isVisibleLedgerReadDocument } from './ledgerReadVisibility';
import type { LedgerReadTiming } from '@/platform/performance/ledgerReadTiming';

/** 평문 가구는 동기적으로 기존 구독을 시작합니다. 보호 가구는 마지막 페이지까지 확인한 뒤에만 반환합니다. */
export function readProtectedLedgerRange(
  scope: ClientSessionScope, startDate: string, endDate: string, transactionType: 'expense' | 'income' | 'all',
  assertCurrent?: () => void,
  timing?: LedgerReadTiming,
): Promise<ProtectedHomeMonth['transactions'] | undefined> | undefined {
  const hint = getMemberProtectionHint(scope);
  if (!hint) return;

  function checkSession() {
    assertCurrent?.();
    if (getClientSessionScope() !== scope) throw new Error('SESSION_CHANGED');
  }
  async function read() {
    if (!await hint) return;
    checkSession();
    if (timing) timing.source = 'server';
    const { getHouseholdQueryClient } = await import('@/composition/webQueryRuntime');
    const rows: ProtectedHomeMonth['transactions'] = [];
    const seen = new Set<string>();
    const cursors = new Set<string>();
    let scanned = 0;
    let after: { afterDate: string; afterId: string } | undefined;
    while (true) {
      checkSession();
      const started = performance.now();
      const page = await getHouseholdQueryClient().execute('ledger.get-range-page.v1',
        { startDate, endDate, transactionType, ...after }, { householdId: scope.householdId }).catch(error => {
        checkSession();
        // 기존 Firestore 읽기와 같이 권한 거절은 소속을, 인증 만료는 원격 세션을 다시 확인합니다.
        if (['FORBIDDEN', 'HOUSEHOLD_FORBIDDEN', 'functions/permission-denied'].includes(error?.code)) {
          requestAuthoritativeMembershipResolution();
        } else if (error?.code === 'AUTH_REQUIRED' || error?.code === 'functions/unauthenticated') {
          requestRemoteSessionRecovery();
        }
        throw error;
      }).finally(() => timing?.page(started));
      checkSession();
      if (page.kind === 'fallback' && !after) return;
      if (page.kind !== 'ready' || !Array.isArray(page.transactions) || !Number.isSafeInteger(page.scanned)
        || page.scanned < page.transactions.length || page.scanned > 5_000) throw new Error('INVALID_LEDGER_PAGE');
      for (const row of page.transactions) {
        const { id, data, digest } = row;
        if (typeof id !== 'string' || !id || id.includes('/') || !/^[a-f0-9]{64}$/.test(digest) || data.householdId !== scope.householdId
          || !isVisibleLedgerReadDocument(data) || typeof data.accountingDate !== 'string'
          || data.accountingDate < startDate || data.accountingDate > endDate
          || (transactionType !== 'all' && (data.transactionType ?? 'expense') !== transactionType)
          || !Number.isSafeInteger(data.amountInWon ?? data.amount)) throw new Error('INVALID_LEDGER_ROW');
        if (seen.has(id)) throw new Error('STATISTICS_CURSOR_REPEATED');
        seen.add(id);
        rows.push(row);
      }
      scanned += page.scanned;
      // 통계의 5만 건 제한은 반환된 지출만이 아니라 삭제·수입을 포함한 원본 수 기준입니다.
      if (transactionType === 'expense' && scanned >= 50_000) throw new Error('STATISTICS_PAGE_LIMIT_EXCEEDED');
      const { nextAfterDate, nextAfterId } = page;
      if (nextAfterId === null && nextAfterDate === null) return rows;
      if (typeof nextAfterId !== 'string' || !nextAfterId || nextAfterId.includes('/') || typeof nextAfterDate !== 'string'
        || nextAfterDate < (after?.afterDate ?? startDate) || nextAfterDate > endDate
        || !page.scanned || cursors.has(nextAfterId)) throw new Error('INVALID_LEDGER_CURSOR');
      cursors.add(nextAfterId);
      after = { afterDate: nextAfterDate, afterId: nextAfterId };
    }
  }
  return read();
}
