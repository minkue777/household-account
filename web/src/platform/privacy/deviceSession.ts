import type { ClientSessionScope } from '@/composition/clientSessionScope';
import { getTodayLocalDate } from '@/lib/utils/date';
import type { DeviceAssetDaily } from '@/platform/reporting/deviceAssetDaily';
import { checkDeviceSession, deviceRequest } from '@/platform/functions-api/devicePrivacy';
import { deviceBindings, preparingDevice } from './deviceBinding';
import { syncDeviceDaily } from './deviceVault';

const visits = new WeakMap<ClientSessionScope, Promise<DeviceAssetDaily | undefined>>();
const settledDay = new WeakMap<ClientSessionScope, string>();

async function sync(scope: ClientSessionScope) {
  const today = getTodayLocalDate();
  const { settled } = await deviceRequest(scope, { action: 'visit' });
  await preparingDevice(scope);
  checkDeviceSession(scope);
  const device = deviceBindings.get(scope);
  if (!device) throw new Error('DEVICE_SESSION_KEY_UNAVAILABLE');
  const latest = await syncDeviceDaily(scope, device, async after => {
    if (deviceBindings.get(scope) !== device) throw new Error('DEVICE_SESSION_CHANGED');
    const page = await deviceRequest(scope, { action: 'page', after, devicePublicKey: device.publicKey });
    return page.rows;
  });
  checkDeviceSession(scope);
  if (settled !== true) throw new Error('DEVICE_VISIT_INCOMPLETE');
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
    if (settledDay.get(scope) !== getTodayLocalDate()) void visitDevice(scope).catch(() => {
      // 다음 접속·온라인 복귀·서울 자정에 마지막으로 확인한 마감부터 재개합니다.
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
