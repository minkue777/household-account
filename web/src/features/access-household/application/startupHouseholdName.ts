import { ADMIN_HOUSEHOLD_VIEW_STORAGE_KEY } from './adminHouseholdViewSelection';
import { SIGNED_IN_MEMBERSHIP_STORAGE_KEY } from './signedInMembershipCache';
import { APP_PAGE_EXIT_KEY, readStartupDisplayMode } from './startupDisplayMode';

/**
 * 표시용 이름만 읽습니다. 인증 scope를 복원하지 않습니다.
 * 첫 HTML에서도 동일한 함수를 실행하므로 본문은 외부 함수에 의존하지 않습니다.
 */
export function readStartupHouseholdName(
  membershipKey = SIGNED_IN_MEMBERSHIP_STORAGE_KEY,
  adminKey = ADMIN_HOUSEHOLD_VIEW_STORAGE_KEY
): string {
  try {
    // typeof window 분기는 서버 build가 상수화하므로, SSR의 미존재도 이 경계에서 처리합니다.
    // 관리자 조회 대상이 남아 있으면 본인 가구 이름을 먼저 노출하지 않습니다.
    if (window.sessionStorage.getItem(adminKey) !== null) return '';
    const stored = JSON.parse(window.localStorage.getItem(membershipKey) ?? 'null');
    const membership = stored?.resolution?.membership;
    const household = stored?.resolution?.household;
    return [1, 2, 3, 4, 5].includes(stored?.version)
      && typeof stored.principalUid === 'string'
      && stored.resolution?.kind === 'membership-found'
      && membership?.status === 'active'
      && typeof membership.householdId === 'string'
      && membership.householdId.trim() !== ''
      && household?.id === membership.householdId
      && typeof household.name === 'string'
      && household.name.trim() !== ''
      ? household.name : '';
  } catch {
    return '';
  }
}

function prepareStartupScreen(readMode: () => string): void {
  const screen = document.querySelector<HTMLElement>('[data-startup-screen]');
  if (!screen) return;
  const mode = readMode();
  if (mode !== 'brand') screen.setAttribute('data-startup-mode', mode);
  else if ((navigator as Navigator & { standalone?: boolean }).standalone) {
    screen.setAttribute('data-startup-ios', '');
    // 설치된 iPhone의 시작 이미지는 상태 표시줄까지 포함합니다. 웹이 그 아래부터
    // 열릴 때도 같은 그림을 아래쪽 기준으로 맞춥니다. 작은 창이나 키보드 높이는 제외합니다.
    const { width, height } = window.screen;
    if (/iPhone|iPod/.test(navigator.userAgent) && width === window.innerWidth && height > width &&
        height > window.innerHeight && height - window.innerHeight < height * 0.12) {
      screen.style.setProperty('--startup-iphone-height', height + 'px');
    }
  }
}

function paintStartupHouseholdName(readName: () => string): void {
  const title = document.querySelector('.startup-title');
  if (!title) return;
  const screen = title.closest('[data-startup-screen]');
  if (screen?.getAttribute('data-startup-mode') !== 'pending') return;
  title.textContent = readName() || '모두의 가계부';
  screen.setAttribute('data-startup-mode', 'brand');
}

// 사용자 값은 HTML에 포함하지 않습니다. 기기의 기존 cache를 읽고 textContent로만 넣습니다.
export const STARTUP_DISPLAY_SCRIPT = `(${prepareStartupScreen.toString()})(()=>(${readStartupDisplayMode.toString()})(${JSON.stringify(ADMIN_HOUSEHOLD_VIEW_STORAGE_KEY)},${JSON.stringify(APP_PAGE_EXIT_KEY)}))`;
export const STARTUP_HOUSEHOLD_NAME_SCRIPT = `(${paintStartupHouseholdName.toString()})(()=>(${readStartupHouseholdName.toString()})(${JSON.stringify(SIGNED_IN_MEMBERSHIP_STORAGE_KEY)},${JSON.stringify(ADMIN_HOUSEHOLD_VIEW_STORAGE_KEY)}))`;
