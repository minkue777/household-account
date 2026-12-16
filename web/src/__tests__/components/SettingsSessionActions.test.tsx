import { act, fireEvent, render, screen } from '@testing-library/react';
import QuickEditOverlaySettings from '@/components/settings/QuickEditOverlaySettings';
import InvitationSettings from '@/components/settings/InvitationSettings';

const mockRead = jest.fn();
const mockWrite = jest.fn();
const mockInvite = jest.fn();
jest.mock('@/lib/bridges/androidBridge', () => ({ AndroidBridge: {
  isAvailable: () => true,
  isQuickEditOverlayEnabled: (...args: unknown[]) => mockRead(...args),
  setQuickEditOverlayEnabled: (...args: unknown[]) => mockWrite(...args),
} }));
jest.mock('@/contexts/HouseholdContext', () => ({ useHousehold: () => ({ householdKey: 'a' }) }));
jest.mock('@/features/access-household/application/householdCommands', () => ({
  householdCommands: { createInvitation: (...args: unknown[]) => mockInvite(...args) },
}));

afterEach(() => {
  jest.useRealTimers();
  jest.clearAllMocks();
  Reflect.deleteProperty(navigator, 'clipboard');
});

it('빠른 편집을 끈 뒤 도착한 초기 설정은 방금 저장한 값을 덮지 않는다', async () => {
  let finish!: (value: boolean) => void;
  mockRead.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  mockWrite.mockResolvedValue(undefined);
  render(<QuickEditOverlaySettings householdId="a" memberId="1" />);
  const toggle = screen.getByRole('switch');
  await act(async () => { fireEvent.click(toggle); });
  expect(mockWrite).toHaveBeenCalledWith('a', '1', false);
  await act(async () => { finish(true); });
  expect(toggle).not.toBeChecked();
});

it('늦은 저장 실패가 다른 회원의 설정에 영향을 주지 않는다', async () => {
  let fail!: (error: Error) => void;
  mockRead.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  mockWrite.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
  const view = render(<QuickEditOverlaySettings householdId="a" memberId="1" />);
  const toggle = screen.getByRole('switch');
  fireEvent.click(toggle);
  fireEvent.click(toggle);
  expect(mockWrite).toHaveBeenCalledTimes(1);
  await act(async () => { view.rerender(<QuickEditOverlaySettings householdId="b" memberId="2" />); });
  await act(async () => { fail(new Error('old user')); });
  expect(toggle).not.toBeChecked();
  expect(toggle).toBeEnabled();
});

it('복사 권한 거절을 안내하고 만료된 초대 코드는 화면에서 치운다', async () => {
  jest.useFakeTimers();
  mockInvite.mockResolvedValue({ invitationCode: 'example', expiresAt: new Date(Date.now() + 300_000).toISOString() });
  const copy = jest.fn().mockRejectedValue(new Error('denied'));
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copy } });
  render(<InvitationSettings />);
  await act(async () => { fireEvent.click(screen.getByText('코드 생성')); });
  await act(async () => { fireEvent.click(screen.getByLabelText('초대 코드 복사')); });
  expect(screen.getByRole('alert')).toHaveTextContent('직접 복사');
  expect(screen.getByText('example')).toBeInTheDocument();
  act(() => { jest.advanceTimersByTime(300_000); });
  expect(screen.queryByText('example')).toBeNull();
  expect(screen.getByText('코드 생성')).toBeEnabled();
});
