import { ADMIN_HOUSEHOLD_VIEW_STORAGE_KEY } from '@/features/access-household/application/adminHouseholdViewSelection';
import { SIGNED_IN_MEMBERSHIP_STORAGE_KEY, writeSignedInMembershipCache } from '@/features/access-household/application/signedInMembershipCache';
import { readStartupHouseholdName, STARTUP_DISPLAY_SCRIPT, STARTUP_HOUSEHOLD_NAME_SCRIPT } from '@/features/access-household/application/startupHouseholdName';
import { IPHONE_INSET_KEY, readStartupDisplayMode, rememberIphoneStartupInset } from '@/features/access-household/application/startupDisplayMode';

function remember(name: string) {
  writeSignedInMembershipCache('uid-1', {
    kind: 'membership-found',
    membership: { householdId: 'household-1', memberId: 'member-1', displayName: '사용자', aggregateVersion: 1, status: 'active', capabilities: [] },
    household: { id: 'household-1', name, createdAt: '2026-10-15T00:00:00.000Z', members: [] },
  });
}

describe('[T-LED-001] hydration 이전 가구명 표시', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, '', '/');
  });

  function paintFirstFrame() {
    document.body.innerHTML = '<div data-startup-screen data-startup-mode="pending"><h1 class="startup-title">모두의 가계부</h1></div>';
    window.eval(STARTUP_DISPLAY_SCRIPT);
    window.eval(STARTUP_HOUSEHOLD_NAME_SCRIPT);
  }

  it('Android 설정에서 뒤로가기로 문서를 다시 받으면 첫 HTML과 React가 모두 내부 이동으로 판단한다', () => {
    const navigation = Object.getOwnPropertyDescriptor(performance, 'getEntriesByType');
    let type = 'back_forward';
    Object.defineProperty(performance, 'getEntriesByType', { configurable: true, value: () => [{ type }] });
    try {
      const expectMode = (mode: 'brand' | 'continuation' | 'admin') => {
        paintFirstFrame();
        expect(document.querySelector('[data-startup-screen]')).toHaveAttribute('data-startup-mode', mode);
        expect(readStartupDisplayMode()).toBe(mode);
      };
      expectMode('brand');
      window.HouseholdNativeBridge = { postMessage: jest.fn(), onmessage: null };
      expectMode('continuation');
      type = 'reload';
      expectMode('brand');
      type = 'back_forward';
      window.__HOUSEHOLD_STARTUP_ELAPSED_MS__ = 0;
      expectMode('brand');
      delete window.__HOUSEHOLD_STARTUP_ELAPSED_MS__;
      window.__HOUSEHOLD_NATIVE_STARTUP__ = true;
      expectMode('brand');
      window.history.replaceState({}, '', '/admin');
      expectMode('admin');
    } finally {
      delete window.HouseholdNativeBridge;
      delete window.__HOUSEHOLD_NATIVE_STARTUP__;
      delete window.__HOUSEHOLD_STARTUP_ELAPSED_MS__;
      if (navigation) Object.defineProperty(performance, 'getEntriesByType', navigation);
      else Reflect.deleteProperty(performance, 'getEntriesByType');
    }
  });

  it.each(['다솜바다네', '아침햇살네', '함께 쓰는 가계부', '<img src=x onerror=alert(1)>네'])('저장된 %s를 HTML 해석 없이 실제 문자로 먼저 표시한다', name => {
    remember(name);
    expect(readStartupHouseholdName()).toBe(name);
    expect(STARTUP_HOUSEHOLD_NAME_SCRIPT).not.toContain(name);
    expect(STARTUP_DISPLAY_SCRIPT).not.toContain(name);
    paintFirstFrame();
    expect(document.querySelector('h1')?.textContent).toBe(name);
    expect(document.querySelector('img')).toBeNull();
    expect(document.querySelector('h1')?.childElementCount).toBe(0);
    expect(document.querySelector('[data-startup-screen]')).toHaveAttribute('data-startup-mode', 'brand');
  });

  it('설치된 iPhone은 제목 HTML이 도착하기 전부터 같은 가구명을 사용하고 임시 속성을 지운다', () => {
    const saved = Object.getOwnPropertyDescriptor(navigator, 'standalone');
    Object.defineProperty(navigator, 'standalone', { configurable: true, value: true });
    try {
      remember('다솜바다네');
      document.body.innerHTML = '<div data-startup-screen data-startup-mode="pending"></div>';
      const screen = document.body.firstElementChild!;
      window.eval(STARTUP_DISPLAY_SCRIPT);
      expect(screen).toHaveAttribute('data-startup-ios');
      expect(screen).toHaveAttribute('data-startup-name', '다솜바다네');
      screen.innerHTML = '<h1 class="startup-title">모두의 가계부</h1>';
      window.eval(STARTUP_HOUSEHOLD_NAME_SCRIPT);
      expect(screen).not.toHaveAttribute('data-startup-name');
      expect(screen).toHaveAttribute('data-startup-mode', 'brand');
      expect(screen.querySelector('h1')).toHaveTextContent('다솜바다네');
    } finally {
      if (saved) Object.defineProperty(navigator, 'standalone', saved);
      else Reflect.deleteProperty(navigator, 'standalone');
    }
  });

  it('같은 세로 화면에서 확인한 여백만 재사용하고 키보드 높이나 손상된 값은 무시한다', () => {
    const saved = Object.getOwnPropertyDescriptor(navigator, 'standalone');
    Object.defineProperty(navigator, 'standalone', { configurable: true, value: true });
    const size = jest.spyOn(window, 'screen', 'get').mockReturnValue({ width: 393, height: 852 } as Screen);
    const width = jest.replaceProperty(window, 'innerWidth', 393);
    const height = jest.replaceProperty(window, 'innerHeight', 793);
    try {
      rememberIphoneStartupInset();
      height.replaceValue(450);
      rememberIphoneStartupInset();
      height.replaceValue(852);
      const firstTop = () => {
        paintFirstFrame();
        return document.querySelector<HTMLElement>('[data-startup-screen]')!.style.getPropertyValue('--startup-last-top');
      };
      expect(firstTop()).toBe('-59px');
      size.mockReturnValue({ width: 390, height: 844 } as Screen);
      expect(firstTop()).toBe('');
      for (const value of ['broken', JSON.stringify({ width: 390, height: 844, inset: 394 })]) {
        localStorage.setItem(IPHONE_INSET_KEY, value);
        expect(firstTop()).toBe('');
      }
    } finally {
      width.restore();
      height.restore();
      size.mockRestore();
      if (saved) Object.defineProperty(navigator, 'standalone', saved);
      else Reflect.deleteProperty(navigator, 'standalone');
    }
  });

  it('로그아웃·손상·다른 가구 ID·탈퇴 Membership·알 수 없는 저장 형식에는 표시하지 않는다', () => {
    remember('다솜바다네');
    const stored = JSON.parse(localStorage.getItem(SIGNED_IN_MEMBERSHIP_STORAGE_KEY)!);
    for (const value of [null, '{broken', JSON.stringify({ ...stored, version: 99 }),
      JSON.stringify({ ...stored, resolution: { ...stored.resolution, household: { ...stored.resolution.household, id: 'other' } } }),
      JSON.stringify({ ...stored, resolution: { ...stored.resolution, membership: { ...stored.resolution.membership, status: 'inactive' } } })]) {
      if (value === null) localStorage.removeItem(SIGNED_IN_MEMBERSHIP_STORAGE_KEY);
      else localStorage.setItem(SIGNED_IN_MEMBERSHIP_STORAGE_KEY, value);
      expect(readStartupHouseholdName()).toBe('');
      paintFirstFrame();
      expect(document.querySelector('h1')?.textContent).toBe('모두의 가계부');
    }
  });

  it('관리자 조회 선택이 남아 있거나 저장소가 거부되면 본인 가구명을 노출하지 않는다', () => {
    remember('다솜바다네');
    sessionStorage.setItem(ADMIN_HOUSEHOLD_VIEW_STORAGE_KEY, JSON.stringify({ householdId: 'other', householdName: '다른 가구' }));
    expect(readStartupHouseholdName()).toBe('');
    paintFirstFrame();
    expect(document.querySelector('h1')?.textContent).toBe('모두의 가계부');
    expect(document.querySelector('[data-startup-screen]')).toHaveAttribute('data-startup-mode', 'admin');
    sessionStorage.clear();
    const denied = jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('Storage denied'); });
    try {
      expect(readStartupHouseholdName()).toBe('');
      expect(paintFirstFrame).not.toThrow();
      expect(document.querySelector('h1')?.textContent).toBe('모두의 가계부');
      expect(document.querySelector('[data-startup-screen]')).toHaveAttribute('data-startup-mode', 'brand');
    } finally {
      denied.mockRestore();
    }
  });

  it.each([
    ['/admin', 'admin'], ['/admin/households', 'admin'], ['/administrator', 'brand'], ['/', 'brand'],
  ])('%s의 첫 HTML과 hydration이 같은 표시 모드 %s를 사용한다', (path, mode) => {
    window.history.replaceState({}, '', path);
    expect(readStartupDisplayMode()).toBe(mode);
    paintFirstFrame();
    expect(document.querySelector('[data-startup-screen]')).toHaveAttribute('data-startup-mode', mode);
  });
});
