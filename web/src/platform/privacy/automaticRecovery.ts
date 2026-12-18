import { getClientSessionScope, type ClientSessionScope } from '@/composition/clientSessionScope';
import { checkDeviceSession, requestDeviceEnrollment } from '@/platform/functions-api/devicePrivacy';
import { deviceBindings, preparingDevice } from './deviceBinding';
import { unwrapEnrollmentKey } from './householdRecovery';
import { recoveryStatus } from './recoveryMarker';
import { hasRecoveryKey, installRecoveryKey, keyScope, verifyRecovery } from './recoverySession';

const pending = new WeakMap<ClientSessionScope, Promise<void>>();

async function connect(scope: ClientSessionScope, reconnect: boolean) {
  checkDeviceSession(scope);
  const status = await recoveryStatus(scope);
  if (status === 'removed' && !reconnect) return;
  // 저장 직후 앱이 닫혔다면 먼저 저장된 키로 검증을 마칩니다.
  if (await hasRecoveryKey(scope)) {
    if (status !== 'enabled') await verifyRecovery(scope);
    return;
  }
  await preparingDevice(scope);
  checkDeviceSession(scope);
  const device = deviceBindings.get(scope);
  if (!device) throw new Error('DEVICE_SESSION_CHANGED');
  const current = () => getClientSessionScope() === scope && deviceBindings.get(scope) === device;
  const wrapped = await requestDeviceEnrollment(scope, device);
  const key = await unwrapEnrollmentKey(keyScope(scope), device, wrapped);
  if (!reconnect && await recoveryStatus(scope) === 'removed') return;
  await installRecoveryKey(scope, key, current);
}

export function ensureAutomaticRecovery(scope: ClientSessionScope, reconnect = false): Promise<void> {
  const existing = pending.get(scope);
  if (existing) return existing;
  const job = connect(scope, reconnect).finally(() => pending.delete(scope));
  pending.set(scope, job);
  return job;
}
