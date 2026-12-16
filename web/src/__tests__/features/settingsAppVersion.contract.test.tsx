import { act, fireEvent, render, screen } from '@testing-library/react';
import SettingsPage from '@/app/settings/page';
import { AndroidBridge } from '@/lib/bridges/androidBridge';
import { isIOS } from '@/lib/pushNotificationService';

jest.mock('@/contexts/CategoryContext', () => ({ useCategoryContext: () => ({ isLoading: false }) }));
const mockLogout = jest.fn();
jest.mock('@/contexts/HouseholdContext', () => ({ useHousehold: () => ({
  currentMember: { id: 'member', name: '테스트' }, household: { id: 'house' }, logout: mockLogout,
  sessionError: '알림 연결 해제에 실패했습니다. 다시 로그아웃해 주세요.',
}) }));
jest.mock('@/lib/pushNotificationService', () => ({ isIOS: jest.fn(() => false) }));
jest.mock('@/components/NotificationSettings', () => () => <span>푸시 설정</span>);
jest.mock('@/components/settings', () => ({
  CardSettings: () => null, CategorySettings: () => null, MerchantRuleSettings: () => null,
  QuickEditOverlaySettings: () => null, RecurringExpenseSettings: () => null,
  InvitationSettings: () => null, ShortcutSettings: () => <span>단축어 설정</span>,
}));
jest.mock('@/lib/bridges/androidBridge', () => ({ AndroidBridge: { isAvailable: jest.fn(), getAppVersion: jest.fn() } }));

it('로그아웃 중 중복 요청을 막고 알림 연결 해제 실패 시 다시 시도할 수 있다', async () => {
  jest.mocked(AndroidBridge.isAvailable).mockReturnValue(false);
  let rejectLogout!: (error: Error) => void;
  mockLogout.mockReturnValueOnce(new Promise((_, reject) => { rejectLogout = reject; }));
  render(<SettingsPage />);
  const button = screen.getByRole('button', { name: '로그아웃' });
  fireEvent.click(button);
  expect(button).toBeDisabled();
  fireEvent.click(button);
  expect(mockLogout).toHaveBeenCalledTimes(1);
  await act(async () => { rejectLogout(new Error('offline')); });
  expect(screen.getByRole('alert')).toHaveTextContent('알림 연결 해제에 실패');
  await act(async () => { fireEvent.click(button); });
  expect(mockLogout).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('alert')).toBeNull();
});

describe('설정의 실제 Android 버전 표시', () => {
  beforeEach(() => { jest.clearAllMocks(); jest.mocked(AndroidBridge.isAvailable).mockReturnValue(true); });
  it('Native versionName을 계약 문구와 함께 표시한다', async () => {
    jest.mocked(AndroidBridge.getAppVersion).mockResolvedValue('1.2.21');
    render(<SettingsPage />);
    expect(await screen.findByText('현재 앱 버전: 1.2.21')).toBeInTheDocument();
  });
  it('bridge 실패에도 알 수 없음 표시를 유지한다', async () => {
    jest.mocked(AndroidBridge.getAppVersion).mockRejectedValue(new Error('bridge unavailable'));
    render(<SettingsPage />);
    expect(await screen.findByText('현재 앱 버전: 알 수 없음')).toBeInTheDocument();
  });
  it('일반 Web에서는 Native bridge를 호출하거나 버전을 표시하지 않는다', () => {
    jest.mocked(AndroidBridge.isAvailable).mockReturnValue(false);
    render(<SettingsPage />);
    expect(AndroidBridge.getAppVersion).not.toHaveBeenCalled();
    expect(screen.queryByText(/현재 앱 버전:/)).not.toBeInTheDocument();
  });
});

it.each([true, false])('iOS 푸시 공개 키 설정 여부(%s)에 따라 푸시만 숨기고 단축어는 유지한다', async enabled => {
  const key = process.env.NEXT_PUBLIC_WEB_PUSH_KEY;
  jest.mocked(AndroidBridge.isAvailable).mockReturnValue(false);
  jest.mocked(isIOS).mockReturnValue(true);
  try {
    process.env.NEXT_PUBLIC_WEB_PUSH_KEY = enabled ? key : '';
    render(<SettingsPage />);
    expect(await screen.findByText('단축어 설정')).toBeVisible();
    expect(Boolean(screen.queryByText('푸시 설정'))).toBe(enabled);
  } finally {
    process.env.NEXT_PUBLIC_WEB_PUSH_KEY = key;
    jest.mocked(isIOS).mockReturnValue(false);
  }
});
