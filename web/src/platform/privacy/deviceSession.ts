import type { ClientSessionScope } from '@/composition/clientSessionScope';
import { getTodayLocalDate } from '@/lib/utils/date';
import { ANDROID_NATIVE_RESUME_EVENT } from '@/platform/android-host/androidLifecycleEvents';
import { checkDeviceSession, settleDeviceVisit } from '@/platform/functions-api/devicePrivacy';
import type { DeviceInboxIssue, startDeviceInboxSync } from './deviceInboxSync';
import { pendingReadinessCheck, RECOVERY_CHANGE_EVENT } from './recoveryMarker';

// 진행 중이거나 성공한 정산만 같은 로그인·서울 날짜 안에서 재사용합니다.
const visits = new WeakMap<ClientSessionScope, { day: string; job: ReturnType<typeof settleDeviceVisit> }>();

export async function visitDevice(scope: ClientSessionScope) {
  checkDeviceSession(scope);
  const day = getTodayLocalDate();
  const existing = visits.get(scope);
  if (existing?.day === day) return existing.job;
  const job = settleDeviceVisit(scope).then(result => {
    if (result.mode === 'enroll' && !result.settled && visits.get(scope)?.job === job) visits.delete(scope);
    return result;
  }).catch(error => {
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
  let mode: 'enroll' | 'session' | undefined;
  let inbox: ReturnType<typeof startDeviceInboxSync> | undefined;
  let checking = false;
  // 저장 후 실제 읽기와 알림 수신 검증이 모두 끝나야 서버에 확인 시각이 남습니다.
  // 전환 전 보조 검사이므로 홈 표시나 정산을 기다리게 하지 않습니다.
  async function checkReadiness() {
    if (checking || !mode || inbox) return;
    checking = true;
    const current = () => {
      if (!mode || inbox) return false;
      checkDeviceSession(scope);
      return true;
    };
    try {
      const complete = await pendingReadinessCheck(scope);
      if (!complete || !current()) return;
      const { probeRecoveryInbox, prepareRecoveryInbox } = await import('./recoverySession');
      if (!current()) return;
      await probeRecoveryInbox(scope, current);
      await prepareRecoveryInbox(scope, current);
      if (current()) complete();
    } catch {
      // 미지원 브라우저나 연결 중단은 준비 완료로 기록하지 않고 다음 방문에 다시 검사합니다.
    } finally {
      checking = false;
    }
  }
  async function resume(attempt: number, manualRetry = false) {
    const id = ++generation;
    window.clearTimeout(timer);
    if (document.visibilityState === 'hidden' || !navigator.onLine) {
      inbox?.pause();
      return;
    }
    timer = window.setTimeout(onResume, 86400000 - ((Date.now() + 9 * 3600000) % 86400000) + 1000);
    let problem: DeviceVisitIssue = 'settlement';
    try {
      const selected = await visitDevice(scope);
      if (id !== generation) return;
      if (selected.mode !== 'inbox') {
        inbox?.pause();
        inbox = undefined;
        if (selected.mode === 'enroll' && mode !== 'enroll') {
          problem = 'connect';
          const { ensureAutomaticRecovery } = await import('./automaticRecovery');
          if (id !== generation) return;
          await ensureAutomaticRecovery(scope);
          if (id !== generation) return;
        }
        mode = selected.mode;
        void checkReadiness();
        if (!selected.settled) {
          problem = 'settlement';
          throw new Error('DEVICE_VISIT_INCOMPLETE');
        }
        report();
        return;
      }
      problem = 'retry';
      mode = undefined;
      if (!inbox) {
        const { startDeviceInboxSync } = await import('./deviceInboxSync');
        if (id !== generation) return;
        checkDeviceSession(scope);
        inbox = startDeviceInboxSync(scope, report, onNewExpenses);
      }
      inbox.resume(manualRetry);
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
  window.addEventListener(RECOVERY_CHANGE_EVENT, checkReadiness);
  onResume();
  function stop() {
    mode = undefined;
    generation++;
    window.clearTimeout(timer);
    inbox?.pause();
    document.removeEventListener('visibilitychange', onResume);
    window.removeEventListener('online', onResume);
    window.removeEventListener('offline', onResume);
    window.removeEventListener(ANDROID_NATIVE_RESUME_EVENT, onResume);
    window.removeEventListener(RECOVERY_CHANGE_EVENT, checkReadiness);
  }
  return { stop, retry: () => void resume(0, true) };
}
