import {
  getClientSessionScope,
  isClientSessionWriteBlocked,
  type ClientSessionScope,
} from '@/composition/clientSessionScope';
import { Platform } from '@/lib/utils/platform';
import { scheduleAfterWebFirstLedgerPaint } from '@/platform/performance/webStartupPerformance';

/** 첫 화면 표시를 지연시키지 않고 같은 세션의 메타데이터 갱신에도 한 번만 등록합니다. */
export function createPwaEndpointRegistration() {
  let scheduledGeneration = 0;
  let cancelPending: (() => void) | undefined;

  function cancel() {
    cancelPending?.();
    cancelPending = undefined;
  }

  function schedule(scope: ClientSessionScope) {
    if (!Platform.isIOSPWA() || scheduledGeneration === scope.sessionGeneration) return;
    scheduledGeneration = scope.sessionGeneration;
    cancel();
    cancelPending = scheduleAfterWebFirstLedgerPaint(() => {
      if (getClientSessionScope() !== scope) return;
      cancelPending = undefined;
      void import('@/platform/pwa/fidEndpointLifecycle').then(({ activatePwaFidEndpoint }) => {
        if (getClientSessionScope() !== scope) return;
        if (isClientSessionWriteBlocked(scope)) {
          scheduledGeneration = 0;
          return;
        }
        return activatePwaFidEndpoint();
      }).catch(() => {
        // 알림 실패는 로그인을 막지 않습니다. 설정에서 등록 상태 확인과 재연결을 제공합니다.
      });
    }, { fallbackMs: 15_000, idleTimeoutMs: 5_000 });
  }

  return { schedule, cancel };
}
