import { ADMIN_HOUSEHOLD_VIEW_STORAGE_KEY } from './adminHouseholdViewSelection';
import { SIGNED_IN_MEMBERSHIP_STORAGE_KEY } from './signedInMembershipCache';
import { APP_PAGE_EXIT_KEY, IPHONE_INSET_KEY, readStartupDisplayMode } from './startupDisplayMode';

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

function prepareStartupScreen(readMode: () => string, readName: () => string, insetKey: string): void {
  // 홈 HTML에서만 잠시 미룬 스타일을 모든 표시 모드에서 복원합니다.
  document.querySelectorAll('link[data-startup-css]').forEach(link => {
    link.removeAttribute('media');
    link.removeAttribute('data-startup-css');
  });
  const screen = document.querySelector<HTMLElement>('[data-startup-screen]');
  if (!screen) return;
  const mode = readMode();
  if (mode !== 'brand') {
    screen.setAttribute('data-startup-mode', mode);
    return;
  }
  const name = readName();
  if (name) screen.setAttribute('data-startup-name', name);
  if ((navigator as Navigator & { standalone?: boolean }).standalone) {
    if (name) screen.querySelector('.startup-iphone-poster')?.setAttribute('data-startup-name', name);
    screen.setAttribute('data-startup-ios', '');
    if (/iPhone/.test(navigator.userAgent)) screen.setAttribute('data-startup-still', '');
    try {
      const saved = JSON.parse(window.localStorage.getItem(insetKey) ?? 'null');
      if (saved?.width === window.screen.width && saved.height === window.screen.height &&
          Number.isInteger(saved.inset) && saved.inset > 0 && saved.inset <= 80) {
        screen.style.setProperty('--startup-last-top', `-${saved.inset}px`);
      }
    } catch {
      // 저장된 여백이 없어도 이름과 그림은 그대로 표시합니다.
    }
    // WebKit은 다음 스크립트가 스타일을 기다릴 때 첫 배치도 미룰 수 있습니다.
    // 가구명과 여백까지 정한 뒤 한 번만 배치를 확정해 포스터를 바로 그리게 합니다.
    screen.getBoundingClientRect();
  }
}

function paintStartupHouseholdName(): void {
  const title = document.querySelector('.startup-title');
  if (!title) return;
  const screen = title.closest('[data-startup-screen]');
  if (screen?.getAttribute('data-startup-mode') !== 'pending') return;
  title.textContent = screen.getAttribute('data-startup-name') || '모두의 가계부';
  screen.removeAttribute('data-startup-name');
  screen.setAttribute('data-startup-mode', 'brand');
}

// 가구명은 HTML에 포함하지 않고 기기에서 한 번 읽어 첫 그림과 실제 제목에 함께 사용합니다.
const adminKey = JSON.stringify(ADMIN_HOUSEHOLD_VIEW_STORAGE_KEY);
const readMode = `()=>(${readStartupDisplayMode.toString()})(${adminKey},${JSON.stringify(APP_PAGE_EXIT_KEY)})`;
const readName = `()=>(${readStartupHouseholdName.toString()})(${JSON.stringify(SIGNED_IN_MEMBERSHIP_STORAGE_KEY)},${adminKey})`;
export const STARTUP_DISPLAY_SCRIPT = `(${prepareStartupScreen.toString()})(${readMode},${readName},${JSON.stringify(IPHONE_INSET_KEY)})`;
export const STARTUP_HOUSEHOLD_NAME_SCRIPT = `(${paintStartupHouseholdName.toString()})()`;
