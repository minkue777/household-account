import { ADMIN_HOUSEHOLD_VIEW_STORAGE_KEY } from '@/features/access-household/application/adminHouseholdViewSelection';
import { SIGNED_IN_MEMBERSHIP_STORAGE_KEY, writeSignedInMembershipCache } from '@/features/access-household/application/signedInMembershipCache';
import { readStartupHouseholdName, STARTUP_DISPLAY_SCRIPT, STARTUP_HOUSEHOLD_NAME_SCRIPT } from '@/features/access-household/application/startupHouseholdName';
import { readStartupDisplayMode } from '@/features/access-household/application/startupDisplayMode';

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

  it.each(['다솜바다네', '아침햇살네', '함께 쓰는 가계부', '<img src=x onerror=alert(1)>네'])('저장된 %s를 HTML 해석 없이 실제 문자로 먼저 표시한다', name => {
    remember(name);
    expect(readStartupHouseholdName()).toBe(name);
    expect(STARTUP_HOUSEHOLD_NAME_SCRIPT).not.toContain(name);
    paintFirstFrame();
    expect(document.querySelector('h1')?.textContent).toBe(name);
    expect(document.querySelector('img')).toBeNull();
    expect(document.querySelector('h1')?.childElementCount).toBe(0);
    expect(document.querySelector('[data-startup-screen]')).toHaveAttribute('data-startup-mode', 'brand');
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
