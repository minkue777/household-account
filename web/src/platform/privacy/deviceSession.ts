import type { ClientSessionScope } from '@/composition/clientSessionScope';
import { getTodayLocalDate } from '@/lib/utils/date';
import { checkDeviceSession, settleDeviceVisit } from '@/platform/functions-api/devicePrivacy';

// 진행 중이거나 성공한 정산만 같은 로그인·서울 날짜 안에서 재사용합니다.
const visits = new WeakMap<ClientSessionScope, { day: string; job: Promise<void> }>();

export async function visitDevice(scope: ClientSessionScope): Promise<void> {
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

export function startDeviceVisits(scope: ClientSessionScope) {
  let timer: number;
  function onResume() {
    window.clearTimeout(timer);
    if (document.visibilityState === 'hidden') return;
    void visitDevice(scope).catch(() => {
      // 다음 접속·온라인 복귀·서울 자정에 누락된 정기지출을 다시 확인합니다.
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
