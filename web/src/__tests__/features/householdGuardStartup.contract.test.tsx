import { act, render, screen } from '@testing-library/react';
import HouseholdGuard from '@/components/HouseholdGuard';
import { StartupDisplayProvider } from '@/contexts/StartupDisplayContext';
import { clearSignedInMembershipCache, writeSignedInMembershipCache } from '@/features/access-household/application/signedInMembershipCache';
import { selectAdminHouseholdView } from '@/features/access-household/application/adminHouseholdViewSelection';

let mockPathname = '/assets';
let mockSession = {
  household: null as { name: string } | null,
  isLoading: false,
  isAuthenticated: true,
  sessionError: null as string | null,
  sessionState: 'ready',
};

jest.mock('next/navigation', () => ({ usePathname: () => mockPathname }));
jest.mock('@/contexts/HouseholdContext', () => ({ useHousehold: () => mockSession }));
jest.mock('next/dynamic', () => () => function Login() {
  return <div data-testid="household-login">로그인 안내</div>;
});

function guardedPage() {
  return <StartupDisplayProvider><HouseholdGuard><div data-testid="page-content" /></HouseholdGuard></StartupDisplayProvider>;
}

describe('[T-LED-001] 문서 최초 시작 화면의 경로·인증 경계', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockPathname = '/assets';
    window.history.replaceState({}, '', '/assets');
    window.localStorage.clear();
    window.sessionStorage.clear();
    mockSession = { household: null, isLoading: false, isAuthenticated: true, sessionError: null, sessionState: 'ready' };
  });
  afterEach(() => jest.useRealTimers());

  function rememberHousehold(name: string, householdId = 'household-1') {
    writeSignedInMembershipCache('uid-1', {
      kind: 'membership-found',
      membership: { householdId, memberId: 'member-1', displayName: '사용자', aggregateVersion: 1, status: 'active', capabilities: [] },
      household: { id: householdId, name, createdAt: '2026-10-15T00:00:00.000Z', members: [] },
    });
  }

  it('인증 전에는 저장된 이름을 표시하되 페이지는 열지 않고, 갱신·삭제를 즉시 반영한다', () => {
    rememberHousehold('또니망고네');
    mockSession = { household: null, isLoading: true, isAuthenticated: false, sessionError: null, sessionState: 'resolving' };
    render(guardedPage());
    expect(screen.getByRole('heading')).toHaveTextContent('또니망고네');
    act(() => jest.advanceTimersByTime(3_500));
    expect(screen.queryByTestId('page-content')).not.toBeInTheDocument();
    expect(screen.queryByTestId('household-login')).not.toBeInTheDocument();
    act(() => rememberHousehold('익태송희네', 'household-2'));
    expect(screen.getByRole('heading')).toHaveTextContent('익태송희네');
    expect(screen.queryByText('또니망고네')).not.toBeInTheDocument();
    act(() => clearSignedInMembershipCache());
    expect(screen.getByRole('heading').textContent).toBe('모두의 가계부');
  });

  it('서버에서 확인한 이름을 우선하고 로그아웃·첫 방문에는 저장된 이름을 표시하지 않는다', () => {
    rememberHousehold('이전 가구네');
    mockSession.household = { name: '새 가구네' };
    const view = render(guardedPage());
    expect(screen.getByRole('heading')).toHaveTextContent('새 가구네');
    for (const sessionState of ['signed-out', 'first-visit', 'legacy-confirmation']) {
      mockSession = { household: null, isLoading: false, isAuthenticated: false, sessionError: null, sessionState };
      view.rerender(guardedPage());
      expect(screen.getByRole('heading').textContent).toBe('모두의 가계부');
    }
  });

  it('관리자 가구 조회는 인증을 기다리되 브랜드 최소시간은 적용하지 않는다', () => {
    rememberHousehold('본인 가구네');
    selectAdminHouseholdView({ householdId: 'household-2', householdName: '조회 가구네' });
    mockSession = { household: null, isLoading: true, isAuthenticated: false, sessionError: null, sessionState: 'resolving' };
    const view = render(guardedPage());
    expect(screen.getByRole('status')).toHaveAttribute('data-startup-mode', 'admin');
    expect(screen.queryByTestId('page-content')).not.toBeInTheDocument();
    expect(screen.queryByTestId('household-login')).not.toBeInTheDocument();
    mockSession = { household: { name: '조회 가구네' }, isLoading: false, isAuthenticated: true, sessionError: null, sessionState: 'ready' };
    view.rerender(guardedPage());
    expect(screen.getByTestId('page-content')).toBeVisible();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('관리자 선택만으로 인증을 우회하지 않고 권한 오류 후 로그인 복구로 간다', () => {
    selectAdminHouseholdView({ householdId: 'household-2', householdName: '조회 가구네' });
    mockSession = { household: null, isLoading: true, isAuthenticated: false, sessionError: null, sessionState: 'resolving' };
    const view = render(guardedPage());
    expect(screen.queryByTestId('page-content')).not.toBeInTheDocument();
    mockSession = { household: null, isLoading: false, isAuthenticated: false, sessionError: '권한 없음', sessionState: 'error' };
    window.sessionStorage.clear();
    view.rerender(guardedPage());
    expect(screen.getByTestId('household-login')).toBeVisible();
    expect(screen.queryByTestId('page-content')).not.toBeInTheDocument();
  });

  it('기기 저장소 접근이 거부되어도 이름만 생략하고 시작 화면을 유지한다', () => {
    mockSession = { household: null, isLoading: true, isAuthenticated: false, sessionError: null, sessionState: 'resolving' };
    const read = jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('Storage denied'); });
    try {
      render(guardedPage());
      expect(screen.getByRole('heading').textContent).toBe('모두의 가계부');
      expect(screen.getByRole('status')).toHaveTextContent('로딩중...');
    } finally {
      read.mockRestore();
    }
  });

  it.each(['/assets', '/settings', '/stats'])('인증된 %s 직접 진입은 최초 3초 후 페이지를 표시한다', pathname => {
    mockPathname = pathname;
    window.history.replaceState({}, '', pathname);
    const view = render(guardedPage());
    expect(screen.getByRole('status')).toHaveTextContent('로딩중...');
    expect(screen.queryByTestId('page-content')).not.toBeInTheDocument();
    act(() => jest.advanceTimersByTime(2_999));
    expect(screen.queryByTestId('page-content')).not.toBeInTheDocument();
    act(() => jest.advanceTimersByTime(1));
    expect(screen.getByTestId('page-content')).toBeVisible();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    mockPathname = '/settings';
    view.rerender(guardedPage());
    expect(screen.getByTestId('page-content')).toBeVisible();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it.each(['/', '/income'])('%s는 최소시간 전에 페이지를 mount하여 홈 조회를 시작한다', pathname => {
    mockPathname = pathname;
    render(guardedPage());
    expect(screen.getByTestId('page-content')).toBeVisible();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('비인증 상태는 최소시간 후 로그인 화면을 표시한다', () => {
    mockSession.isAuthenticated = false;
    render(guardedPage());
    expect(screen.getByRole('status')).toBeVisible();
    expect(screen.queryByTestId('household-login')).not.toBeInTheDocument();
    act(() => jest.advanceTimersByTime(2_999));
    expect(screen.queryByTestId('household-login')).not.toBeInTheDocument();
    act(() => jest.advanceTimersByTime(1));
    expect(screen.getByTestId('household-login')).toBeVisible();
    expect(screen.queryByTestId('page-content')).not.toBeInTheDocument();
  });

  it('현재 가구명을 실제 글자로 표시하고 가구 전환·해제 시 이전 이름을 남기지 않는다', () => {
    const view = render(guardedPage());
    expect(screen.getByRole('heading').textContent).toBe('모두의 가계부');
    expect(screen.getByText('가계부 · 자산관리')).toBeVisible();

    for (const name of ['또니망고네', '익태송희네', '함께 쓰는 가계부']) {
      mockSession.household = { name };
      view.rerender(guardedPage());
      expect(screen.getByRole('heading')).toHaveTextContent(name);
      expect(screen.getByRole('status')).toHaveTextContent('가계부 · 자산관리');
    }

    mockSession.household = null;
    mockSession.isAuthenticated = false;
    view.rerender(guardedPage());
    expect(screen.getByRole('heading').textContent).toBe('모두의 가계부');
    expect(screen.queryByText('함께 쓰는 가계부')).not.toBeInTheDocument();
    expect(screen.queryByTestId('household-login')).not.toBeInTheDocument();
    act(() => jest.advanceTimersByTime(3_000));
    expect(screen.getByTestId('household-login')).toBeVisible();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('인증 실패는 최소시간을 기다리지 않고 로그인 복구 화면을 표시한다', () => {
    mockSession = { household: null, isLoading: false, isAuthenticated: false, sessionError: 'offline', sessionState: 'error' };
    render(guardedPage());
    expect(screen.getByTestId('household-login')).toBeVisible();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.queryByTestId('page-content')).not.toBeInTheDocument();
  });

  it('연결 재확인이 일시 실패하면 현재 화면을 유지하고 재시도를 제공한다', () => {
    mockPathname = '/';
    const view = render(guardedPage());
    const page = screen.getByTestId('page-content');
    const retrySession = jest.fn();
    Object.assign(mockSession, { remoteSessionStatus: 'degraded', sessionError: '연결 오류', retrySession });
    view.rerender(guardedPage());
    expect(screen.getByTestId('page-content')).toBe(page);
    expect(screen.getByRole('alert')).toHaveTextContent('연결 오류');
    act(() => screen.getByRole('button', { name: '다시 시도' }).click());
    expect(retrySession).toHaveBeenCalledTimes(1);
  });

  it.each(['/admin', '/admin/households'])('%s는 인증·최소시간 대기를 우회한다', pathname => {
    mockPathname = pathname;
    mockSession = { household: null, isLoading: true, isAuthenticated: false, sessionError: null, sessionState: 'resolving' };
    render(guardedPage());
    expect(screen.getByTestId('page-content')).toBeVisible();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.queryByTestId('household-login')).not.toBeInTheDocument();
  });
});
