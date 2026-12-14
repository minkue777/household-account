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
    expect(screen.getByRole('status')).toHaveAttribute('data-startup-screen');
    expect(screen.getByRole('status')).toHaveAttribute('aria-busy', 'true');
    nextFrame();
    view.rerender(<StartupHandoff><AppLoadingScreen key="ledger" /></StartupHandoff>);
    nextFrame();
    expect(postMessage).not.toHaveBeenCalled();
    view.rerender(<StartupHandoff><main>준비된 홈</main></StartupHandoff>);
    nextFrame();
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

  it('동적 로그인 청크가 준비될 때까지 기존 시작 화면 marker를 유지한다', () => {
    const tree = () => <StartupDisplayProvider><StartupHandoff>
      <HouseholdGuard><main>홈</main></HouseholdGuard>
    </StartupHandoff></StartupDisplayProvider>;
    const view = render(tree());
    act(() => jest.advanceTimersByTime(3_016));
    expect(screen.getByRole('status')).toHaveAttribute('data-startup-screen');
    expect(postMessage).not.toHaveBeenCalled();
    mockLoginReady = true;
    view.rerender(tree());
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
