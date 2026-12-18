import type { ClientSessionScope } from '@/composition/clientSessionScope';
import type { DeviceAssetDaily } from '@/platform/reporting/deviceAssetDaily';
import { checkDeviceSession, deviceRequest } from '@/platform/functions-api/devicePrivacy';
import { readDeviceKey, saveDeviceKey, syncDeviceDaily } from './deviceVault';
import { recoverDeviceKey, type DeviceBackup } from './deviceKeys';
import { deviceBindings as active } from './deviceBinding';

const visits = new WeakMap<ClientSessionScope, Promise<DeviceAssetDaily | undefined>>();
const settledDay = new WeakMap<ClientSessionScope, string>();

export function activeDeviceKey(scope: ClientSessionScope) {
  return active.get(scope);
}

export async function connectDevice(scope: ClientSessionScope, backup: DeviceBackup, code: string, enrolling: boolean) {
  checkDeviceSession(scope);
  const key = await recoverDeviceKey(scope.householdId, backup, code.trim());
  await visits.get(scope)?.catch(() => undefined);
  checkDeviceSession(scope);
  const vault = { ...scope, keyId: backup.keyId };
  await saveDeviceKey(vault, key);
  const stored = await readDeviceKey(vault);
  if (!stored) throw new Error('DEVICE_STORAGE_UNAVAILABLE');
  if (enrolling) {
    const result = await deviceRequest(scope, { action: 'enroll', backup });
    if (result.keyId !== backup.keyId) throw new Error('DEVICE_KEY_CHANGED');
  }
  checkDeviceSession(scope);
  active.set(scope, { keyId: backup.keyId, key: stored });
  settledDay.delete(scope);
}

const day = () => new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);

async function sync(scope: ClientSessionScope) {
  const today = day();
  const { keyId, settled } = await deviceRequest(scope, { action: 'visit' });
  if (!keyId) {
    active.delete(scope);
    if (settled) settledDay.set(scope, today);
    return;
  }
  const vault = { ...scope, keyId };
  const key = await readDeviceKey(vault);
  checkDeviceSession(scope);
  if (!key) {
    active.delete(scope);
    return;
  }
  if (active.get(scope)?.keyId !== keyId) active.set(scope, { keyId, key });
  const latest = await syncDeviceDaily(vault, key, async after =>
    (await deviceRequest(scope, { action: 'page', keyId, after })).rows);
  checkDeviceSession(scope);
  if (!settled) throw new Error('DEVICE_VISIT_INCOMPLETE');
  settledDay.set(scope, today);
  return latest;
}

export function visitDevice(scope: ClientSessionScope) {
  const pending = visits.get(scope);
  if (pending) return pending;
  const job = sync(scope).finally(() => visits.delete(scope));
  visits.set(scope, job);
  return job;
}

export function startDeviceVisits(scope: ClientSessionScope) {
  let timer: number;
  function onResume() {
    window.clearTimeout(timer);
    if (document.visibilityState === 'hidden') return;
    if (settledDay.get(scope) !== day()) void visitDevice(scope).catch(() => {
      // 로그인과 기존 가계부는 계속 사용하고 다음 접속 때 미완료 일자부터 재개합니다.
    });
    timer = window.setTimeout(onResume, 86400000 - ((Date.now() + 9 * 3600000) % 86400000) + 1000);
  }
  document.addEventListener('visibilitychange', onResume);
  window.addEventListener('online', onResume);
  onResume();
  return () => {
    window.clearTimeout(timer);
    document.removeEventListener('visibilitychange', onResume);
    window.removeEventListener('online', onResume);
  };
}
