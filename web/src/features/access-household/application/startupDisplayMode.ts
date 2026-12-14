import { ADMIN_HOUSEHOLD_VIEW_STORAGE_KEY } from './adminHouseholdViewSelection';

export const PWA_PAGE_EXIT_KEY = 'household.pwa.page-exit';

export function rememberPwaPageExit() {
  try {
    window.sessionStorage.setItem(PWA_PAGE_EXIT_KEY, String(Date.now()));
  } catch {
    // 저장소를 사용할 수 없는 경우에도 화면 이동은 계속합니다.
  }
}

/** 표시만 구분합니다. 관리자 권한과 조회 범위는 기존 인증 경로가 검증합니다. */
export function readStartupDisplayMode(
  adminKey = ADMIN_HOUSEHOLD_VIEW_STORAGE_KEY,
  exitKey = PWA_PAGE_EXIT_KEY
): 'admin' | 'brand' | 'continuation' {
  try {
    const path = window.location.pathname;
    if (path === '/admin' || path.startsWith('/admin/') || window.sessionStorage.getItem(adminKey) !== null) {
      return 'admin';
    }
    if ((navigator as Navigator & { standalone?: boolean }).standalone && /iPad|iPhone|iPod/.test(navigator.userAgent)) {
      // 배포 교체·화면 요청 실패 시 Next가 같은 창에서 문서 전체를 다시 엽니다.
      const navigation = performance.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined;
      if (document.referrer.startsWith(location.origin + '/') || navigation?.type === 'reload' ||
          navigation?.type === 'back_forward') return 'continuation';

      // 알림이 기존 창을 직접 이동시키면 referrer가 없을 수 있습니다.
      // pagehide는 탐색 시작 직후에도 발생하므로 양방향 차이를 문서 기준으로 고정합니다.
      const exit = Number(window.sessionStorage.getItem(exitKey));
      if (exit > 0 && Math.abs(performance.timeOrigin - exit) < 10_000) return 'continuation';
    }
    return 'brand';
  } catch {
    return 'brand';
  }
}
