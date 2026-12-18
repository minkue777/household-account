import { httpsCallable } from 'firebase/functions';
import { getClientSessionScope, isClientSessionWriteBlocked, type ClientSessionScope } from '@/composition/clientSessionScope';
import type { DeviceBackup, SealedPayload } from '@/platform/privacy/deviceKeys';
import { getFidSafeFirebaseFunctions } from './fidSafeFirebaseFunctions';

type Request = { action: 'status' } | { action: 'visit' } |
  { action: 'enroll'; backup: DeviceBackup } | { action: 'page'; keyId: string; after: string };
interface Response {
  status: { backup: DeviceBackup | null };
  visit: { keyId: string | null; settled: boolean };
  enroll: { keyId: string };
  page: { rows: Array<{ localDate: string; sealed: SealedPayload }> };
}

export function checkDeviceSession(scope: ClientSessionScope) {
  if (getClientSessionScope() !== scope || isClientSessionWriteBlocked(scope)
      || scope.accessMode !== 'member') throw new Error('DEVICE_SESSION_CHANGED');
}

export async function deviceRequest<R extends Request>(scope: ClientSessionScope, request: R): Promise<Response[R['action']]> {
  checkDeviceSession(scope);
  const call = httpsCallable<unknown, Response[R['action']] & { action: string }>(
    getFidSafeFirebaseFunctions(), 'syncDevicePrivacy', { timeout: 95000 }
  );
  const { data } = await call({ ...request, householdId: scope.householdId, memberId: scope.memberId });
  checkDeviceSession(scope);
  if (data?.action !== request.action) throw new Error('DEVICE_RESPONSE_INVALID');
  return data;
}
