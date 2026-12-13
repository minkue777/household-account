import { getClientSessionScope, setClientSessionWriteBlocked, type ClientSessionScope } from '@/composition/clientSessionScope';
import { withinDeadline } from '@/platform/network/operationDeadline';
import type { Household } from '@/types/household';

export const INITIALIZATION_FAILED_MESSAGE = '가계부는 생성되었지만 기본 설정 초기화에 실패했습니다. 다시 시도해 주세요.';
export const SESSION_RESOLUTION_TIMEOUT_MS = 20_000;
export const HOUSEHOLD_READ_TIMEOUT_MS = 20_000;

export function requiresInitialization(household: Household): boolean {
  return household.initializationStatus === 'pending' || household.initializationStatus === 'failed';
}

/** 로그인 시도와 가구 세션은 서로 다른 시점에 바뀔 수 있습니다. */
export async function loadInitializedHousehold(
  scope: ClientSessionScope,
  isCurrentAttempt: () => boolean,
  prefetched?: Household
): Promise<Household | undefined> {
  const current = () => isCurrentAttempt() && getClientSessionScope() === scope;
  const read = async () => {
    const { getHousehold } = await import('@/lib/householdService');
    if (!current()) return;
    const household = await withinDeadline(
      getHousehold(scope.householdId),
      HOUSEHOLD_READ_TIMEOUT_MS,
      'HOUSEHOLD_READ_TIMEOUT'
    );
    if (current()) return household;
  };

  if (!current()) return;
  const household = prefetched ?? await read();
  if (!current() || !household) return;
  if (household.id !== scope.householdId) throw new Error('가계부 정보가 현재 세션과 일치하지 않습니다.');
  if (!requiresInitialization(household)) return household;
  setClientSessionWriteBlocked(scope, true);
  const { householdCommands } = await import('./householdCommands');
  if (!current()) return;
  const result = await withinDeadline(
    householdCommands.retryInitialization(scope.householdId),
    SESSION_RESOLUTION_TIMEOUT_MS,
    'SESSION_RESOLUTION_TIMEOUT'
  );
  if (!current()) return;
  if (result.initializationStatus !== 'completed') throw new Error(INITIALIZATION_FAILED_MESSAGE);

  // 초기화가 변경한 기본 카테고리와 버전을 같은 가구에서 한 번만 다시 읽습니다.
  const refreshed = await read();
  if (!current() || !refreshed) return;
  if (refreshed.id !== scope.householdId || requiresInitialization(refreshed)) {
    throw new Error(INITIALIZATION_FAILED_MESSAGE);
  }
  return refreshed;
}
