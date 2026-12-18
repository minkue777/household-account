import { httpsCallable } from 'firebase/functions';
import { getClientSessionScope, isClientSessionWriteBlocked, type ClientSessionScope } from '@/composition/clientSessionScope';
import { getFidSafeFirebaseFunctions } from './fidSafeFirebaseFunctions';

export function checkDeviceSession(scope: ClientSessionScope) {
  if (getClientSessionScope() !== scope || isClientSessionWriteBlocked(scope)
      || scope.accessMode !== 'member') throw new Error('DEVICE_SESSION_CHANGED');
}

export async function authorizeDeviceRead(scope: ClientSessionScope): Promise<void> {
  checkDeviceSession(scope);
  const { householdId, memberId, principalUid } = scope;
  const call = httpsCallable<unknown, Record<string, unknown>>(
    getFidSafeFirebaseFunctions(), 'syncDevicePrivacy', { timeout: 15000 }
  );
  const { data } = await call({ action: 'authorize', householdId, memberId });
  checkDeviceSession(scope);
  if (data?.action !== 'authorize' || data.householdId !== householdId ||
      data.memberId !== memberId || data.principalUid !== principalUid) throw new Error('DEVICE_ACCESS_DENIED');
}

export async function settleDeviceVisit(scope: ClientSessionScope): Promise<void> {
  checkDeviceSession(scope);
  const call = httpsCallable<unknown, { action: string; settled: boolean }>(
    getFidSafeFirebaseFunctions(), 'syncDevicePrivacy', { timeout: 95000 }
  );
  const { data } = await call({ action: 'visit', householdId: scope.householdId, memberId: scope.memberId });
  checkDeviceSession(scope);
  if (data?.action !== 'visit' || data.settled !== true) throw new Error('DEVICE_VISIT_INCOMPLETE');
}
