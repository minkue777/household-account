import { act, fireEvent, render, screen, within } from '@testing-library/react';
import SettingsPage from '@/app/settings/page';
import HouseholdRecoverySettings from '@/components/settings/HouseholdRecoverySettings';
import { AppDialogProvider } from '@/contexts/AppDialogContext';
import {
  forgetRecovery, getRecoverySession, hasRecoveryKey, prepareRecoveryInbox, probeRecoveryInbox, registerRecovery, verifyRecovery,
} from '@/platform/privacy/recoverySession';

jest.mock('@/platform/privacy/recoverySession', () => ({
  forgetRecovery: jest.fn(), getRecoverySession: jest.fn(), hasRecoveryKey: jest.fn(),
  prepareRecoveryInbox: jest.fn(), probeRecoveryInbox: jest.fn(), registerRecovery: jest.fn(), verifyRecovery: jest.fn(),
}));
const mockHousehold = jest.fn();
jest.mock('@/contexts/HouseholdContext', () => ({ useHousehold: () => mockHousehold() }));
jest.mock('@/contexts/CategoryContext', () => ({ useCategoryContext: () => ({ isLoading: false }) }));
jest.mock('@/components/NotificationSettings', () => () => null);
jest.mock('@/lib/bridges/androidBridge', () => ({ AndroidBridge: { isAvailable: () => false } }));
jest.mock('@/lib/pushNotificationService', () => ({ isIOS: () => false }));
jest.mock('@/components/settings', () => ({
  CardSettings: () => null, CategorySettings: () => null, MerchantRuleSettings: () => null,
  RecurringExpenseSettings: () => null, InvitationSettings: () => null, ShortcutSettings: () => null,
  QuickEditOverlaySettings: () => null,
}));

const scope = { householdId: 'home', memberId: 'member', principalUid: 'user', sessionGeneration: 1 };
const envelope = 'gk1.' + 'A'.repeat(80);
const code = 'B'.repeat(42) + 'A';
const toggle = () => screen.getByRole('button', { name: /기기 복구 키/ });
const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(getRecoverySession).mockReturnValue(scope);
  jest.mocked(hasRecoveryKey).mockResolvedValue(false);
  jest.mocked(registerRecovery).mockResolvedValue(undefined);
  jest.mocked(prepareRecoveryInbox).mockResolvedValue(undefined);
  jest.mocked(probeRecoveryInbox).mockResolvedValue(undefined);
  jest.mocked(verifyRecovery).mockResolvedValue(undefined);
  jest.mocked(forgetRecovery).mockResolvedValue(undefined);
});

async function open(saved = false) {
  jest.mocked(hasRecoveryKey).mockResolvedValue(saved);
  render(<AppDialogProvider><HouseholdRecoverySettings householdId="home" memberId="member" /></AppDialogProvider>);
  expect(hasRecoveryKey).not.toHaveBeenCalled();
  fireEvent.click(toggle());
  await screen.findByRole('button', { name: saved ? '다시 확인' : '이 기기에 등록' });
}

it('검증된 시범 가구의 일반 가구원 설정에서만 복구 항목을 연다', async () => {
  const enabled = {
    household: { id: 'home', devicePilot: true }, currentMember: { id: 'member' },
    isAuthenticated: true, isSessionVerified: true, adminHouseholdView: null,
  };
  mockHousehold.mockReturnValue(enabled);
  const { rerender } = render(<SettingsPage />);
  expect(await screen.findByRole('button', { name: /기기 복구 키/ })).toBeVisible();
  for (const change of [
    { isAuthenticated: false }, { isSessionVerified: false }, { adminHouseholdView: {} },
    { household: { id: 'home' } }, { currentMember: null },
  ]) {
    mockHousehold.mockReturnValue({ ...enabled, ...change });
    rerender(<SettingsPage />);
    expect(screen.queryByRole('button', { name: /기기 복구 키/ })).toBeNull();
  }
  expect(hasRecoveryKey).not.toHaveBeenCalled();
});

it('두 입력을 가리고 등록 즉시 비우며 확인이 끝나기 전에는 중복 제출하지 않는다', async () => {
  await open();
  expect(screen.queryByRole('button', { name: '알림 암호화 확인' })).toBeNull();
  expect(screen.getByText(/서버 키는 아직 유지됩니다/)).toBeVisible();
  const inputs = ['복구 정보', '복구 코드'].map(name => screen.getByLabelText(name));
  for (const input of inputs) expect(input).toHaveAttribute('type', 'password');
  let finish!: () => void;
  jest.mocked(registerRecovery).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  fill('복구 정보', envelope);
  fill('복구 코드', code);
  const button = screen.getByRole('button', { name: '이 기기에 등록' });
  fireEvent.click(button);
  for (const input of inputs) expect(input).toHaveValue('');
  expect(button).toBeDisabled();
  fireEvent.click(button);
  expect(registerRecovery).toHaveBeenCalledTimes(1);
  expect(registerRecovery).toHaveBeenCalledWith(scope, envelope, code, expect.any(Function));
  await act(async () => finish());
  expect(screen.getByText(/복구 키를 등록했습니다/)).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '다시 확인' }));
  expect(await screen.findByText(/저장된 키로 현재 카테고리를 열어 확인했습니다/)).toBeVisible();
  expect(verifyRecovery).toHaveBeenCalledWith(scope);
});

it('등록된 기기에서 명시적으로 누를 때 한 번만 시험하고 설정이 바뀌지 않았음을 알린다', async () => {
  await open(true);
  const button = screen.getByRole('button', { name: '알림 암호화 확인' });
  expect(probeRecoveryInbox).not.toHaveBeenCalled();
  expect(screen.getByText(/실제 알림을 보내거나 설정을 바꾸지 않고/)).toBeVisible();
  fireEvent.click(button);
  expect(button).toBeDisabled();
  fireEvent.click(button);
  expect(probeRecoveryInbox).toHaveBeenCalledTimes(1);
  expect(await screen.findByRole('status')).toHaveTextContent('암호화된 테스트 문구를 열었습니다. 알림 설정은 그대로입니다.');
  expect(registerRecovery).not.toHaveBeenCalled();
  expect(verifyRecovery).not.toHaveBeenCalled();
  expect(prepareRecoveryInbox).not.toHaveBeenCalled();
  expect(forgetRecovery).not.toHaveBeenCalled();
});

it('기기 전환 준비는 별도 버튼에서 한 번만 시작하고 확인 유효 기간과 전환 여부를 구분한다', async () => {
  await open(true);
  const button = screen.getByRole('button', { name: '이 기기 전환 준비' });
  expect(screen.getByText(/7일간 유효하며 자동으로 전환되지 않습니다/)).toBeVisible();
  expect(prepareRecoveryInbox).not.toHaveBeenCalled();
  fireEvent.click(button);
  expect(button).toBeDisabled();
  fireEvent.click(button);
  expect(prepareRecoveryInbox).toHaveBeenCalledTimes(1);
  expect(probeRecoveryInbox).not.toHaveBeenCalled();
  expect(await screen.findByRole('status')).toHaveTextContent('현재 처리 방식은 그대로입니다.');
  jest.mocked(prepareRecoveryInbox).mockRejectedValueOnce(new Error('private-confirm-error'));
  fireEvent.click(button);
  expect(await screen.findByRole('alert')).toHaveTextContent('전환 준비를 확인하지 못했습니다');
  expect(document.body.innerHTML).not.toContain('private-confirm-error');
});

it('알림 암호화 미지원과 확인 실패를 구분하고 비밀값이나 응답을 노출하지 않는다', async () => {
  await open(true);
  jest.mocked(probeRecoveryInbox).mockRejectedValueOnce(new Error('DEVICE_INBOX_UNSUPPORTED'))
    .mockRejectedValueOnce(new Error(code));
  const button = screen.getByRole('button', { name: '알림 암호화 확인' });
  fireEvent.click(button);
  expect(await screen.findByRole('alert')).toHaveTextContent('지원하지 않습니다');
  fireEvent.click(button);
  expect(await screen.findByRole('alert')).toHaveTextContent('알림 암호화를 확인하지 못했습니다');
  expect(document.body.innerHTML).not.toContain(code);
  expect(screen.queryByRole('status')).toBeNull();
});

it('파일 크기를 읽기 전에 제한하며 유효한 파일은 가린 채 사용하고 오류 원문을 표시하지 않는다', async () => {
  await open();
  const input = screen.getByLabelText('파일 선택');
  const read = jest.fn().mockResolvedValue(envelope);
  const select = (body: string) => fireEvent.change(input, {
    target: { files: [Object.assign(new File([body], 'device.gk1'), { text: read })] },
  });
  select(envelope + 'extra');
  expect(await screen.findByRole('alert')).toHaveTextContent('복구 파일을 읽지 못했습니다');
  expect(read).not.toHaveBeenCalled();
  select(envelope);
  expect(await screen.findByText('복구 파일을 읽었습니다.')).toBeVisible();
  expect(screen.getByLabelText('복구 정보')).toHaveValue(envelope);
  fill('복구 코드', code);
  jest.mocked(registerRecovery).mockRejectedValueOnce(new Error(envelope + code));
  fireEvent.click(screen.getByRole('button', { name: '이 기기에 등록' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('등록하지 못했습니다');
  expect(document.body.innerHTML).not.toContain(envelope);
  expect(document.body.innerHTML).not.toContain(code);
  expect(screen.getByLabelText('복구 정보')).toHaveValue('');
  expect(screen.getByLabelText('복구 코드')).toHaveValue('');
});

it('입력 오류는 기기로 보내지 않고 저장 후 확인 실패는 키를 덮어쓰지 않고 다시 확인한다', async () => {
  await open();
  fill('복구 정보', envelope);
  fill('복구 코드', 'incorrect');
  fireEvent.click(screen.getByRole('button', { name: '이 기기에 등록' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('43자');
  expect(registerRecovery).not.toHaveBeenCalled();
  fill('복구 정보', envelope);
  fill('복구 코드', code);
  jest.mocked(registerRecovery).mockRejectedValueOnce(new Error(code));
  jest.mocked(hasRecoveryKey).mockResolvedValue(true);
  fireEvent.click(screen.getByRole('button', { name: '이 기기에 등록' }));
  expect(await screen.findByRole('button', { name: '다시 확인' })).toBeEnabled();
  expect(screen.getByRole('alert')).toHaveTextContent(/확인하지 못했습니다/);
  expect(screen.queryByLabelText('복구 코드')).toBeNull();
  expect(forgetRecovery).not.toHaveBeenCalled();
});

it('삭제 확인을 취소하거나 도중에 사용자가 바뀌면 삭제하지 않는다', async () => {
  await open(true);
  const ask = async () => {
    fireEvent.click(screen.getByRole('button', { name: '기기에서 삭제' }));
    return within(await screen.findByRole('dialog', { name: '기기 복구 키 삭제' }));
  };
  const first = await ask();
  await act(async () => { fireEvent.click(first.getByRole('button', { name: '취소' })); });
  expect(forgetRecovery).not.toHaveBeenCalled();
  const second = await ask();
  jest.mocked(getRecoverySession).mockReturnValue({ ...scope, sessionGeneration: 2 });
  await act(async () => { fireEvent.click(second.getByRole('button', { name: '삭제' })); });
  expect(forgetRecovery).not.toHaveBeenCalled();
});

it('확인하고 삭제하면 이 기기의 등록 화면을 다시 보여준다', async () => {
  await open(true);
  fireEvent.click(screen.getByRole('button', { name: '기기에서 삭제' }));
  const dialog = await screen.findByRole('dialog', { name: '기기 복구 키 삭제' });
  fireEvent.click(within(dialog).getByRole('button', { name: '삭제' }));
  expect(await screen.findByRole('button', { name: '이 기기에 등록' })).toBeEnabled();
  expect(forgetRecovery).toHaveBeenCalledWith(scope);
});

it('패널을 닫거나 재로그인하면 진행 중인 등록을 무효화한다', async () => {
  await open();
  jest.mocked(registerRecovery).mockReturnValueOnce(new Promise(() => {}));
  fill('복구 정보', envelope);
  fill('복구 코드', code);
  fireEvent.click(screen.getByRole('button', { name: '이 기기에 등록' }));
  const current = jest.mocked(registerRecovery).mock.calls[0][3];
  expect(current()).toBe(true);
  jest.mocked(getRecoverySession).mockReturnValue({ ...scope });
  expect(current()).toBe(false);
  jest.mocked(getRecoverySession).mockReturnValue(scope);
  fireEvent.click(toggle());
  expect(current()).toBe(false);
  fireEvent.click(toggle());
  expect(await screen.findByLabelText('복구 코드')).toHaveValue('');
});
