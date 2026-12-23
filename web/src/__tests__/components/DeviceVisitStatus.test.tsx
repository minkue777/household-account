import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import DeviceVisitStatus from '@/components/DeviceVisitStatus';
import HouseholdGuard from '@/components/HouseholdGuard';
import { clearClientSessionScope, requireClientSessionScope, setClientSessionScope } from '@/composition/clientSessionScope';
import type { DeviceVisitIssue } from '@/platform/privacy/deviceSession';

const mockRouter = { push: jest.fn(), replace: jest.fn() };
const mockEnabled = jest.fn();
const mockAvailable = jest.fn();
const mockStart = jest.fn();
const mockRetry = jest.fn();
const mockStop = jest.fn();
const mockAfterPaint = jest.fn();
jest.mock('@/platform/privacy/deviceInvitation', () => ({}));
jest.mock('@/platform/privacy/recoverySession', () => ({}));
jest.mock('@/contexts/HouseholdContext', () => ({
  useHousehold: () => ({
    isAuthenticated: true, isSessionVerified: true,
    household: { id: 'home', name: '테스트네', devicePilot: true }, currentMember: { id: 'member' },
    adminHouseholdView: null,
  }),
}));
jest.mock('next/navigation', () => ({ useRouter: () => mockRouter, usePathname: () => window.location.pathname }));
jest.mock('@/platform/performance/webStartupPerformance', () => ({
  scheduleAfterWebFirstHomeCompletePaint: (...args: unknown[]) => mockAfterPaint(...args),
}));
jest.mock('@/lib/bridges/androidBridge', () => ({
  AndroidBridge: { isAvailable: () => mockAvailable(), isQuickEditOverlayEnabled: () => mockEnabled() },
}));
jest.mock('@/platform/privacy/deviceSession', () => ({
  startDeviceVisits: (...args: unknown[]) => mockStart(...args),
}));

const session = { sessionGeneration: 1, householdId: 'home', principalUid: 'user', memberId: 'member', accessMode: 'member' as const };
function report(issue: DeviceVisitIssue | undefined) {
  act(() => mockStart.mock.calls[0][1](issue));
}
async function receive(...ids: string[]) {
  await act(async () => { mockStart.mock.calls[0][2](ids); });
}
function mount() {
  const result = render(<DeviceVisitStatus scope={requireClientSessionScope()} />);
  expect(mockStart).not.toHaveBeenCalled();
  act(() => mockAfterPaint.mock.calls[0][0]());
  return result;
}

beforeEach(() => {
  jest.resetAllMocks();
  setClientSessionScope(session);
  mockStart.mockReturnValue({ stop: mockStop, retry: mockRetry });
  mockAfterPaint.mockReturnValue(jest.fn());
  mockAvailable.mockReturnValue(true);
  mockEnabled.mockResolvedValue(true);
  window.history.replaceState({}, '', '/');
});
afterEach(() => clearClientSessionScope());

it('개인 가계부의 기기 연결 안내와 동기화는 관리자 화면에서 중단하고 가계부로 돌아오면 재개한다', async () => {
  function page(path: string) {
    window.history.replaceState({}, '', path);
    return <HouseholdGuard><main>{path}</main></HouseholdGuard>;
  }
  const view = render(page('/admin'));
  expect(screen.getByRole('main')).toBeVisible();
  expect(mockAfterPaint).not.toHaveBeenCalled();

  view.rerender(page('/'));
  await waitFor(() => expect(mockAfterPaint).toHaveBeenCalledTimes(1));
  act(() => mockAfterPaint.mock.calls[0][0]());
  report('missing');
  expect(screen.getByRole('main')).toHaveTextContent('테스트네');
  expect(await screen.findByRole('textbox', { name: '초대 코드' })).toBeVisible();
  expect(screen.queryByText('/')).toBeNull();
  view.rerender(page('/settings'));
  expect(screen.getByRole('main')).toHaveTextContent('/settings');
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
  view.rerender(page('/'));
  expect(screen.getByRole('heading', { name: '가계부 다시 연결' })).toBeVisible();

  view.rerender(page('/admin'));
  expect(mockStop).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('status')).toBeNull();
  view.rerender(page('/admin/households'));
  expect(mockAfterPaint).toHaveBeenCalledTimes(1);
  view.rerender(page('/'));
  await waitFor(() => expect(mockAfterPaint).toHaveBeenCalledTimes(2));
});

it('첫 화면을 기다렸다가 복구 키 미등록과 일시적 실패를 구별해 안내하고 화면 종료 시 정리한다', async () => {
  const view = mount();
  report('missing');
  expect(await screen.findByRole('textbox', { name: '초대 코드' })).toBeVisible();
  expect(screen.getByRole('main')).not.toHaveTextContent('이 기기 관리');
  expect(screen.getByRole('main')).not.toHaveTextContent('복구 키');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('link', { name: '설정 열기' })).toHaveAttribute('href', '/settings');
  expect(screen.getByRole('button', { name: '연결하기' })).toBeVisible();
  report('connect');
  expect(screen.queryByRole('main')).toBeNull();
  expect(screen.getByRole('status')).toHaveTextContent('자동으로 연결하지 못했습니다');
  expect(screen.getByRole('status')).not.toHaveTextContent('결제 내역을 동기화');
  report('unsupported');
  expect(screen.getByRole('status')).toHaveTextContent('다른 등록 기기');
  report('retry');
  expect(screen.getByRole('status')).toHaveTextContent('결제 내역을 동기화하지 못했습니다.');
  fireEvent.click(screen.getByRole('button', { name: '다시 시도' }));
  expect(mockRetry).toHaveBeenCalledTimes(1);
  report('settlement');
  expect(screen.getByRole('status')).toHaveTextContent('가계부 정산을 완료하지 못했습니다.');
  expect(screen.getByRole('status')).not.toHaveTextContent('결제 내역');
  fireEvent.click(screen.getByRole('button', { name: '다시 시도' }));
  expect(mockRetry).toHaveBeenCalledTimes(2);
  report(undefined);
  expect(screen.queryByRole('status')).toBeNull();
  view.unmount();
  expect(mockStop).toHaveBeenCalledTimes(1);
});

it('여러 결제를 받으면 가장 최근 한 건만 자동으로 열고 이전 것은 직접 열 수 있다', async () => {
  mount();
  await receive('earlier', 'later');
  expect(mockRouter.replace).toHaveBeenCalledTimes(1);
  expect(mockRouter.replace).toHaveBeenCalledWith('/?edit=later', { scroll: false });
  fireEvent.click(screen.getByRole('button', { name: '새 결제 1건 편집' }));
  expect(mockRouter.push).toHaveBeenCalledWith('/?edit=earlier', { scroll: false });
  expect(screen.queryByRole('status')).toBeNull();
});

it('확정한 지출과 남은 수신함 결과가 함께 와도 첫 자동 편집을 취소하지 않는다', async () => {
  mount();
  await act(async () => {
    const receiveEdits = mockStart.mock.calls[0][2];
    receiveEdits(['confirmed']);
    receiveEdits(['replayed']);
  });
  expect(mockRouter.replace).toHaveBeenCalledTimes(1);
  expect(mockRouter.replace).toHaveBeenCalledWith('/?edit=confirmed', { scroll: false });
  fireEvent.click(screen.getByRole('button', { name: '새 결제 1건 편집' }));
  expect(mockRouter.push).toHaveBeenCalledWith('/?edit=replayed', { scroll: false });
});

it('기존 입력이나 다른 화면을 자동 전환하지 않는다', async () => {
  window.history.replaceState({}, '', '/assets');
  const view = mount();
  await receive('first');
  expect(mockRouter.replace).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '닫기' }));
  window.history.replaceState({}, '', '/');
  view.rerender(<><DeviceVisitStatus scope={requireClientSessionScope()} /><div role="dialog" aria-modal="true" /></>);
  await receive('second');
  expect(mockRouter.replace).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '새 결제 1건 편집' }));
  expect(mockRouter.push).not.toHaveBeenCalled();
});

it('다른 운영체제, 자동 편집 해제, 회원 교체 후에는 편집을 열지 않는다', async () => {
  mount();
  mockAvailable.mockReturnValueOnce(false);
  await receive('one');
  expect(mockEnabled).not.toHaveBeenCalled();
  mockEnabled.mockResolvedValueOnce(false);
  await receive('two');
  mockEnabled.mockImplementationOnce(async () => {
    setClientSessionScope({ ...session, principalUid: 'other' });
    return true;
  });
  await receive('three');
  expect(mockRouter.replace).not.toHaveBeenCalled();
  expect(mockRouter.push).not.toHaveBeenCalled();
  expect(screen.queryByRole('status')).toBeNull();
});
