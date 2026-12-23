import { ADMIN_HOUSEHOLD_VIEW_STORAGE_KEY } from './adminHouseholdViewSelection';

// 이전 버전의 iPhone 문서에서 새 문서로 넘어올 때도 읽을 수 있도록 키는 유지합니다.
export const APP_PAGE_EXIT_KEY = 'household.pwa.page-exit';
export const IPHONE_INSET_KEY = 'household.pwa.startup-inset.v1';

/** 첫 화면이 열린 뒤에만 측정합니다. 가로 화면·키보드·확대 상태의 창 크기는 제외합니다. */
export function rememberIphoneStartupInset() {
  const { width, height } = window.screen;
  if (width >= height || window.innerWidth !== width || (window.visualViewport?.scale ?? 1) !== 1) return;
  const inset = height - window.innerHeight;
  if (inset < 0 || inset > 80) return;
  try {
    window.localStorage.setItem(IPHONE_INSET_KEY, JSON.stringify({ width, height, inset }));
  } catch {
    // 저장할 수 없는 기기는 현재 창 높이만 사용합니다.
  }
}

export function rememberAppPageExit() {
  try {
    window.sessionStorage.setItem(APP_PAGE_EXIT_KEY, String(Date.now()));
  } catch {
    // 저장소를 사용할 수 없는 경우에도 화면 이동은 계속합니다.
  }
}

/** 첫 HTML에도 그대로 삽입합니다. 표시만 결정하며 인증과 조회 권한에는 사용하지 않습니다. */
export function readStartupDisplayMode(
  adminKey = ADMIN_HOUSEHOLD_VIEW_STORAGE_KEY,
  exitKey = APP_PAGE_EXIT_KEY
): 'admin' | 'brand' | 'continuation' {
  try {
    const path = window.location.pathname;
    if (path === '/admin' || path.startsWith('/admin/') || window.sessionStorage.getItem(adminKey) !== null) {
      return 'admin';
    }
    const android = typeof window.HouseholdNativeBridge?.postMessage === 'function';
    // 앱이 첫 문서에만 넣는 신호가 있으면 네이티브 시작 그림을 그대로 이어갑니다.
    if (android && (typeof window.__HOUSEHOLD_STARTUP_ELAPSED_MS__ === 'number' ||
      window.__HOUSEHOLD_NATIVE_STARTUP__ === true)) return 'brand';
    const iphone = (navigator as Navigator & { standalone?: boolean }).standalone && /iPad|iPhone|iPod/.test(navigator.userAgent);
    if (android || iphone) {
      // 배포 교체·화면 요청 실패 시 Next가 같은 창에서 문서 전체를 다시 엽니다.
      const navigation = performance.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined;
      // Android에서 직접 새로고침한 경우는 기존의 시작·오류 복구 절차를 유지합니다.
      if (navigation?.type === 'reload') return android ? 'brand' : 'continuation';
      if (navigation?.type === 'back_forward' || document.referrer.startsWith(location.origin + '/')) {
        return 'continuation';
      }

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
