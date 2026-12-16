import { StrictMode } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import AppLoadingScreen from '@/components/AppLoadingScreen';
import HouseholdGuard from '@/components/HouseholdGuard';
import GuestPage from '@/app/guest/page';
import { StartupDisplayProvider } from '@/contexts/StartupDisplayContext';
import { StartupHandoff } from '@/contexts/StartupHandoff';

let mockLoginReady = false;
let mockPathname = '/';
let mockAuthenticated = false;
const mockReplace = jest.fn();
const mockRouter = { replace: mockReplace };
jest.mock('next/navigation', () => ({
  usePathname: () => mockPathname,
  useRouter: () => mockRouter,
}));
jest.mock('@/contexts/HouseholdContext', () => ({
  useHousehold: () => ({
    household: null,
    sessionState: 'signed-out',
    isLoading: false,
    isAuthenticated: mockAuthenticated,
    sessionError: null,
  }),
}));
jest.mock('next/dynamic', () => (
  _load: unknown,
  { loading: Loading }: { loading: React.ComponentType }
) => function DeferredLogin() {
  return mockLoginReady ? <main>로그인</main> : <Loading />;
});

describe('공통 웹 시작 화면과 기존 Android 앱의 시작 화면 인계', () => {
  let postMessage: jest.Mock;

  beforeEach(() => {
    jest.useFakeTimers();
    localStorage.clear();
    sessionStorage.clear();
    mockLoginReady = false;
    mockPathname = '/';
    window.history.replaceState({}, '', '/');
    mockAuthenticated = false;
    mockReplace.mockClear();
    window.__HOUSEHOLD_NATIVE_STARTUP__ = true;
    postMessage = jest.fn(message => {
      const request = JSON.parse(message);
      window.HouseholdNativeBridge?.onmessage?.({
        data: JSON.stringify({
          contractVersion: 'android-bridge-response.v1',
          requestId: request.requestId,
          result: { kind: 'succeeded', value: {} },
        }),
      });
    });
    window.HouseholdNativeBridge = { postMessage, onmessage: null };
  });

  afterEach(() => {
    cleanup();
    delete window.__HOUSEHOLD_NATIVE_STARTUP__;
    delete window.__HOUSEHOLD_STARTUP_ELAPSED_MS__;
    delete window.HouseholdNativeBridge;
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  function nextFrame() {
    act(() => jest.advanceTimersByTime(16));
  }

  it.each(['홈', '로그인', '가입', '오류'])('최초 commit이 %s 실제 화면이면 다음 frame에 한 번 보낸다', content => {
    const view = render(<StartupHandoff><main>{content}</main></StartupHandoff>);
    expect(postMessage).not.toHaveBeenCalled();
    nextFrame();
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(JSON.parse(postMessage.mock.calls[0][0])).toMatchObject({
      contractVersion: 'android-bridge.v1', operation: 'startup.content-ready', payload: {},
    });
    view.rerender(<StartupHandoff><AppLoadingScreen /></StartupHandoff>);
    expect(screen.getByRole('status')).not.toHaveAttribute('data-startup-screen');
    expect(screen.queryByText('가계부 · 자산관리')).not.toBeInTheDocument();
    view.rerender(<StartupHandoff><main>{content}</main></StartupHandoff>);
    nextFrame();
    expect(postMessage).toHaveBeenCalledTimes(1);
  });

  it('인증 로딩에서 원장 로딩으로 교체되는 동안 보내지 않고 전체 준비 뒤에 보낸다', () => {
    const view = render(<StartupHandoff><AppLoadingScreen key="auth" /></StartupHandoff>);
    const initialScreen = screen.getByRole('status');
    const initialTitle = screen.getByRole('heading');
    expect(screen.getByRole('status')).toHaveAttribute('data-startup-screen');
    expect(screen.getByRole('status')).toHaveAttribute('aria-busy', 'true');
    nextFrame();
    view.rerender(<StartupHandoff><AppLoadingScreen key="ledger" /></StartupHandoff>);
    nextFrame();
    expect(screen.getByRole('status')).toBe(initialScreen);
    expect(screen.getByRole('heading')).toBe(initialTitle);
    expect(postMessage).not.toHaveBeenCalled();
    view.rerender(<StartupHandoff><main>준비된 홈</main></StartupHandoff>);
    nextFrame();
    expect(initialScreen).not.toBeInTheDocument();
    expect(postMessage).toHaveBeenCalledTimes(1);
  });

  it('frame 전에 새 로딩이 생기면 이전 로딩 cleanup으로 시작 화면을 내리지 않는다', () => {
    const view = render(<StartupHandoff><AppLoadingScreen /></StartupHandoff>);
    nextFrame();
    view.rerender(<StartupHandoff><main>이전 화면</main></StartupHandoff>);
    view.rerender(<StartupHandoff><AppLoadingScreen /></StartupHandoff>);
    nextFrame();
    expect(postMessage).not.toHaveBeenCalled();
  });

  function loginTree() {
    return <StartupDisplayProvider><StartupHandoff>
      <HouseholdGuard><main>홈</main></HouseholdGuard>
    </StartupHandoff></StartupDisplayProvider>;
  }

  function expectLoginAfter(remainingMs: number) {
    mockLoginReady = true;
    render(loginTree());
    act(() => jest.advanceTimersByTime(remainingMs - 1));
    expect(screen.getByRole('status')).toHaveAttribute('data-startup-screen');
    expect(postMessage).not.toHaveBeenCalled();
    act(() => jest.advanceTimersByTime(1));
    expect(screen.getByRole('main')).toHaveTextContent('로그인');
    expect(postMessage).not.toHaveBeenCalled();
    nextFrame();
  }

  it.each([
    { nativeMs: 1_200, remainingMs: 1_400 },
    { nativeMs: 0, remainingMs: 2_600 },
  ])('Android에서 그림을 본 $nativeMs ms와 문서 시작 후 400ms를 합쳐 3초만 기다린다', ({ nativeMs, remainingMs }) => {
    delete window.__HOUSEHOLD_NATIVE_STARTUP__;
    window.__HOUSEHOLD_STARTUP_ELAPSED_MS__ = nativeMs;
    jest.advanceTimersByTime(400);
    expectLoginAfter(remainingMs);
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(JSON.parse(postMessage.mock.calls[0][0])).toMatchObject({ operation: 'startup.content-ready', payload: {} });
  });

  it.each([2_600, 3_500])('Android 표시 %i ms와 문서 준비 400ms로 3초를 채웠으면 바로 본문을 표시한다', nativeMs => {
    delete window.__HOUSEHOLD_NATIVE_STARTUP__;
    window.__HOUSEHOLD_STARTUP_ELAPSED_MS__ = nativeMs;
    jest.advanceTimersByTime(400);
    mockLoginReady = true;
    render(loginTree());
    expect(screen.getByRole('main')).toHaveTextContent('로그인');
    nextFrame();
    expect(postMessage).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '3000'])(
    'Android 경과 시간이 %p이면 웹에서 3초를 표시하고 인계 신호를 보내지 않는다', elapsed => {
      delete window.__HOUSEHOLD_NATIVE_STARTUP__;
      Object.assign(window, { __HOUSEHOLD_STARTUP_ELAPSED_MS__: elapsed });
      jest.advanceTimersByTime(400);
      expectLoginAfter(3_000);
      expect(postMessage).not.toHaveBeenCalled();
    }
  );

  it('일반 브라우저에는 Android 경과 시간 값이 있어도 웹의 3초를 그대로 적용한다', () => {
    delete window.HouseholdNativeBridge;
    delete window.__HOUSEHOLD_NATIVE_STARTUP__;
    window.__HOUSEHOLD_STARTUP_ELAPSED_MS__ = 3_500;
    jest.advanceTimersByTime(400);
    expectLoginAfter(3_000);
    expect(postMessage).not.toHaveBeenCalled();
  });

  it.each(['기존', '새'])('%s Android에서 3초가 지나도 로그인 화면이 준비될 때까지 인계를 보류한다', version => {
    if (version === '새') {
      delete window.__HOUSEHOLD_NATIVE_STARTUP__;
      window.__HOUSEHOLD_STARTUP_ELAPSED_MS__ = 3_500;
    }
    const view = render(loginTree());
    act(() => jest.advanceTimersByTime(3_016));
    expect(screen.getByRole('status')).toHaveAttribute('data-startup-screen');
    expect(postMessage).not.toHaveBeenCalled();
    mockLoginReady = true;
    view.rerender(loginTree());
    expect(screen.getByRole('main')).toHaveTextContent('로그인');
    nextFrame();
    expect(postMessage).toHaveBeenCalledTimes(1);
  });

  it.each(['/', '/admin'])('%s의 실제 Suspense가 해소되기 전에는 시작 화면을 유지한다', async pathname => {
    mockPathname = pathname;
    window.history.replaceState({}, '', pathname);
    mockAuthenticated = true;
    let ready = false;
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    function DeferredPage() {
      if (!ready) throw pending;
      return <main>준비된 페이지</main>;
    }
    render(<StartupHandoff><HouseholdGuard><DeferredPage /></HouseholdGuard></StartupHandoff>);
    nextFrame();
    expect(screen.getByRole('status')).toHaveAttribute('data-startup-screen');
    expect(screen.getByRole('status')).toHaveAttribute('data-startup-mode', pathname === '/admin' ? 'admin' : 'brand');
    expect(postMessage).not.toHaveBeenCalled();

    await act(async () => { ready = true; finish(); await pending; });
    expect(screen.getByRole('main')).toHaveTextContent('준비된 페이지');
    nextFrame();
    expect(postMessage).toHaveBeenCalledTimes(1);
  });

  it('게스트 경로에서 홈으로 이동하는 동안 빈 DOM을 준비된 화면으로 보내지 않는다', () => {
    mockPathname = '/guest';
    mockAuthenticated = true;
    const view = render(<StartupHandoff><HouseholdGuard><GuestPage /></HouseholdGuard></StartupHandoff>);
    expect(mockReplace).toHaveBeenCalledWith('/');
    nextFrame();
    expect(screen.getByRole('status')).toHaveAttribute('data-startup-screen');
    expect(postMessage).not.toHaveBeenCalled();

    mockPathname = '/';
    view.rerender(<StartupHandoff><HouseholdGuard><main>준비된 홈</main></HouseholdGuard></StartupHandoff>);
    nextFrame();
    expect(postMessage).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, false])('네이티브 로딩이 없는 Android(flag=%s)는 브리지가 있어도 웹 시작 화면만 한 번 표시한다', flag => {
    window.__HOUSEHOLD_NATIVE_STARTUP__ = flag;
    const view = render(<StartupHandoff><AppLoadingScreen /></StartupHandoff>);
    nextFrame();
    expect(screen.getByRole('status')).toHaveAttribute('data-startup-screen');
    view.rerender(<StartupHandoff><main>홈</main></StartupHandoff>);
    nextFrame();
    view.rerender(<StartupHandoff><AppLoadingScreen /></StartupHandoff>);
    expect(screen.getByRole('status')).not.toHaveAttribute('data-startup-screen');
    expect(postMessage).not.toHaveBeenCalled();
  });

  it('Native bridge가 없으면 지원 flag만으로 요청하지 않는다', () => {
    delete window.HouseholdNativeBridge;
    render(<StartupHandoff><main>홈</main></StartupHandoff>);
    nextFrame();
    expect(postMessage).not.toHaveBeenCalled();
  });

  it('StrictMode effect 재시작과 로딩 cleanup은 한 번의 전환으로 수렴한다', () => {
    const view = render(<StrictMode><StartupHandoff><AppLoadingScreen /></StartupHandoff></StrictMode>);
    nextFrame();
    expect(postMessage).not.toHaveBeenCalled();
    view.rerender(<StrictMode><StartupHandoff><main>홈</main></StartupHandoff></StrictMode>);
    nextFrame();
    expect(postMessage).toHaveBeenCalledTimes(1);
  });

  it('루트가 제거되면 취소된 frame이 늦게 실행되어도 보내지 않는다', () => {
    let pending: FrameRequestCallback | undefined;
    jest.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => { pending = callback; return 1; });
    const cancel = jest.spyOn(window, 'cancelAnimationFrame');
    const view = render(<StartupHandoff><AppLoadingScreen /></StartupHandoff>);
    view.unmount();
    expect(cancel).toHaveBeenCalledWith(1);
    act(() => pending?.(16));
    expect(postMessage).not.toHaveBeenCalled();
  });
});
