import { fireEvent, render, screen } from '@testing-library/react';
import SettingsPage from '@/app/settings/page';
import { clearClientSessionScope, setClientSessionScope } from '@/composition/clientSessionScope';

let mockPilot = true;
jest.mock('@/contexts/CategoryContext', () => ({ useCategoryContext: () => ({ isLoading: false }) }));
jest.mock('@/contexts/HouseholdContext', () => ({ useHousehold: () => ({
  currentMember: { id: 'member', name: '회원' }, isSessionVerified: true,
  household: { id: 'home', devicePilot: mockPilot ? { keyId: null } : undefined },
}) }));
jest.mock('@/lib/pushNotificationService', () => ({ isIOS: () => false }));
jest.mock('@/components/NotificationSettings', () => () => null);
jest.mock('@/components/settings', () => ({
  CardSettings: () => null, CategorySettings: () => null, MerchantRuleSettings: () => null,
  QuickEditOverlaySettings: () => null, RecurringExpenseSettings: () => null,
  InvitationSettings: () => null, ShortcutSettings: () => null,
}));
jest.mock('@/lib/bridges/androidBridge', () => ({ AndroidBridge: { isAvailable: () => false } }));
jest.mock('@/platform/functions-api/devicePrivacy', () => ({
  checkDeviceSession: jest.fn(), deviceRequest: async () => ({ backup: null }),
}));
jest.mock('@/platform/privacy/deviceKeys', () => ({
  createDeviceKey: async () => ({ code: '가상 복구 코드', backup: {} }),
}));

const session = { sessionGeneration: 1, principalUid: 'one', householdId: 'home', memberId: 'member', accessMode: 'member' as const };
afterEach(clearClientSessionScope);

it('가구원 정보가 같아도 로그인 세션이 교체되면 화면에 복구 코드를 남기지 않는다', async () => {
  mockPilot = true;
  setClientSessionScope(session);
  const page = render(<SettingsPage />);
  fireEvent.click(await screen.findByRole('button', { name: '기기 키 관리' }));
  fireEvent.click(await screen.findByRole('button', { name: '기기 키 만들기' }));
  expect(await screen.findByText('가상 복구 코드')).toBeVisible();
  setClientSessionScope({ ...session, sessionGeneration: 2 });
  page.rerender(<SettingsPage />);
  expect(screen.queryByText('가상 복구 코드')).toBeNull();
  expect(screen.getByRole('button', { name: '기기 키 관리' })).toHaveAttribute('aria-expanded', 'false');
});

it('일반 가구, 다른 가구 세션, 관리자 조회에는 키 관리가 보이지 않는다', () => {
  mockPilot = false;
  setClientSessionScope(session);
  const page = render(<SettingsPage />);
  expect(screen.queryByText('기기 키 관리')).toBeNull();
  mockPilot = true;
  setClientSessionScope({ ...session, householdId: 'other' });
  page.rerender(<SettingsPage />);
  expect(screen.queryByText('기기 키 관리')).toBeNull();
  setClientSessionScope({ ...session, accessMode: 'administrator-readonly' });
  page.rerender(<SettingsPage />);
  expect(screen.queryByText('기기 키 관리')).toBeNull();
});
