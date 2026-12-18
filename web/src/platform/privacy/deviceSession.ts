import type { ClientSessionScope } from '@/composition/clientSessionScope';
import { getTodayLocalDate } from '@/lib/utils/date';
import { ANDROID_NATIVE_RESUME_EVENT } from '@/platform/android-host/androidLifecycleEvents';
import { checkDeviceSession, settleDeviceVisit } from '@/platform/functions-api/devicePrivacy';
import type { DeviceInboxIssue, startDeviceInboxSync } from './deviceInboxSync';

// 진행 중이거나 성공한 정산만 같은 로그인·서울 날짜 안에서 재사용합니다.
const visits = new WeakMap<ClientSessionScope, { day: string; job: ReturnType<typeof settleDeviceVisit> }>();

export async function visitDevice(scope: ClientSessionScope) {
  checkDeviceSession(scope);
  const day = getTodayLocalDate();
  const existing = visits.get(scope);
  if (existing?.day === day) return existing.job;
  const job = settleDeviceVisit(scope).catch(error => {
    if (visits.get(scope)?.job === job) visits.delete(scope);
    throw error;
  });
  visits.set(scope, { day, job });
  return job;
}

export type DeviceVisitIssue = DeviceInboxIssue | 'connect';
export function startDeviceVisits(
  scope: ClientSessionScope, report: (issue?: DeviceVisitIssue) => void, onNewExpenses: (ids: string[]) => void,
) {
  let timer: number;
  let generation = 0;
  let connected = false;
  let inbox: ReturnType<typeof startDeviceInboxSync> | undefined;
  async function resume(attempt: number) {
    const id = ++generation;
    window.clearTimeout(timer);
    if (document.visibilityState === 'hidden' || !navigator.onLine) {
      inbox?.pause();
      return;
    }
    timer = window.setTimeout(onResume, 86400000 - ((Date.now() + 9 * 3600000) % 86400000) + 1000);
    let problem: DeviceVisitIssue = 'retry';
    try {
      const selected = await visitDevice(scope);
      if (id !== generation) return;
      if (selected !== 'inbox') {
        inbox?.pause();
        inbox = undefined;
        if (selected === 'enroll' && !connected) {
          problem = 'connect';
          const { ensureAutomaticRecovery } = await import('./automaticRecovery');
          if (id !== generation) return;
          await ensureAutomaticRecovery(scope);
          if (id !== generation) return;
          connected = true;
        }
        report();
        return;
      }
      if (!inbox) {
        const { startDeviceInboxSync } = await import('./deviceInboxSync');
        if (id !== generation) return;
        checkDeviceSession(scope);
        inbox = startDeviceInboxSync(scope, report, onNewExpenses);
      }
      inbox.resume();
    } catch {
      if (id !== generation) return;
      inbox?.pause();
      if (attempt < 2) {
        window.clearTimeout(timer);
        timer = window.setTimeout(() => void resume(attempt + 1), attempt === 0 ? 5000 : 30000);
      } else report(problem);
    }
  }
  function onResume() { void resume(0); }
  document.addEventListener('visibilitychange', onResume);
  window.addEventListener('online', onResume);
  window.addEventListener('offline', onResume);
  window.addEventListener(ANDROID_NATIVE_RESUME_EVENT, onResume);
  onResume();
  function stop() {
    generation++;
    window.clearTimeout(timer);
    inbox?.pause();
    document.removeEventListener('visibilitychange', onResume);
    window.removeEventListener('online', onResume);
    window.removeEventListener('offline', onResume);
    window.removeEventListener(ANDROID_NATIVE_RESUME_EVENT, onResume);
  }
  return { stop, retry: onResume };
}
