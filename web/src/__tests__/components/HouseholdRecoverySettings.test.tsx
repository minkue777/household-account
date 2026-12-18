import { act, fireEvent, render, screen, within } from '@testing-library/react';
import SettingsPage from '@/app/settings/page';
import HouseholdRecoverySettings from '@/components/settings/HouseholdRecoverySettings';
import { ensureAutomaticRecovery } from '@/platform/privacy/automaticRecovery';
import { RECOVERY_CHANGE_EVENT } from '@/platform/privacy/recoveryMarker';
import { issueDeviceInvitation, joinDeviceInvitation } from '@/platform/privacy/deviceInvitation';
import { AppDialogProvider } from '@/contexts/AppDialogContext';
import {
  forgetRecovery, getRecoverySession, hasRecoveryKey, prepareRecoveryInbox, probeRecoveryInbox, registerRecovery, verifyRecovery,
} from '@/platform/privacy/recoverySession';

jest.mock('@/platform/privacy/automaticRecovery', () => ({ ensureAutomaticRecovery: jest.fn() }));
jest.mock('@/platform/privacy/deviceInvitation', () => ({
  issueDeviceInvitation: jest.fn(), joinDeviceInvitation: jest.fn(),
}));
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
const toggle = () => screen.getByRole('button', { name: /이 기기 관리/ });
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
  await screen.findByRole('button', { name: saved ? '연결 확인' : '자동 연결 재시도' });
}

async function openManual() {
  await open();
  expect(screen.queryByLabelText('복구 정보')).toBeNull();
  expect(screen.queryByLabelText('복구 코드')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '복구 파일로 연결' }));
}

it('검증된 시범 가구의 일반 가구원 설정에서만 복구 항목을 연다', async () => {
  const enabled = {
    household: { id: 'home', devicePilot: true }, currentMember: { id: 'member' },
    isAuthenticated: true, isSessionVerified: true, adminHouseholdView: null,
  };
  mockHousehold.mockReturnValue(enabled);
  const { rerender } = render(<SettingsPage />);
  expect(await screen.findByRole('button', { name: /이 기기 관리/ })).toBeVisible();
  for (const change of [
    { isAuthenticated: false }, { isSessionVerified: false }, { adminHouseholdView: {} },
    { household: { id: 'home' } }, { currentMember: null },
  ]) {
    mockHousehold.mockReturnValue({ ...enabled, ...change });
    rerender(<SettingsPage />);
    expect(screen.queryByRole('button', { name: /이 기기 관리/ })).toBeNull();
  }
  expect(hasRecoveryKey).not.toHaveBeenCalled();
});

it('두 입력을 가리고 등록 즉시 비우며 확인이 끝나기 전에는 중복 제출하지 않는다', async () => {
  await openManual();
  expect(screen.queryByRole('button', { name: '연결 확인' })).toBeNull();
  expect(screen.queryByText(/서버 키|암호화/)).toBeNull();
  const inputs = ['복구 정보', '복구 코드'].map(name => screen.getByLabelText(name));
  for (const input of inputs) expect(input).toHaveAttribute('type', 'password');
  let finish!: () => void;
  jest.mocked(registerRecovery).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  fill('복구 정보', envelope);
  fill('복구 코드', code);
  const button = screen.getByRole('button', { name: '연결하기' });
  fireEvent.click(button);
  for (const input of inputs) expect(input).toHaveValue('');
  expect(button).toBeDisabled();
  fireEvent.click(button);
  expect(registerRecovery).toHaveBeenCalledTimes(1);
  expect(registerRecovery).toHaveBeenCalledWith(scope, envelope, code, expect.any(Function));
  await act(async () => finish());
  expect(screen.getByText(/가계부에 연결되어 있습니다/)).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '연결 확인' }));
  expect(await screen.findByText(/가계부와 결제 알림 연결을 확인했습니다/)).toBeVisible();
  expect(prepareRecoveryInbox).toHaveBeenCalledWith(scope, expect.any(Function));
  expect(probeRecoveryInbox).toHaveBeenCalledWith(scope, expect.any(Function));
});

it('설정이 열린 동안 자동 연결이 끝나면 별도 입력 없이 연결 상태를 갱신한다', async () => {
  await open();
  expect(screen.queryByLabelText('복구 코드')).toBeNull();
  expect(ensureAutomaticRecovery).not.toHaveBeenCalled();
  jest.mocked(hasRecoveryKey).mockResolvedValue(true);
  act(() => { window.dispatchEvent(new Event(RECOVERY_CHANGE_EVENT)); });
  expect(await screen.findByRole('button', { name: '연결 확인' })).toBeEnabled();
  expect(screen.queryByRole('button', { name: '복구 파일로 연결' })).toBeNull();
  expect(document.body.textContent).not.toMatch(/복구 키|암호화|전환 준비|등록/);
  expect(prepareRecoveryInbox).not.toHaveBeenCalled();
  expect(probeRecoveryInbox).not.toHaveBeenCalled();
});

it('이 기기를 다시 연결할 때 실제 저장을 확인하며 한 번에 한 요청만 보낸다', async () => {
  await open();
  const button = screen.getByRole('button', { name: '자동 연결 재시도' });
  fireEvent.click(button);
  expect(button).toBeDisabled();
  fireEvent.click(button);
  expect(await screen.findByRole('alert')).toHaveTextContent('연결하지 못했습니다');
  expect(ensureAutomaticRecovery).toHaveBeenCalledTimes(1);
  expect(ensureAutomaticRecovery).toHaveBeenCalledWith(scope, true);
  expect(screen.queryByRole('button', { name: '연결 확인' })).toBeNull();
  jest.mocked(hasRecoveryKey).mockResolvedValue(true);
  fireEvent.click(button);
  expect(await screen.findByRole('button', { name: '연결 확인' })).toBeEnabled();
  expect(hasRecoveryKey).toHaveBeenCalledTimes(3);
  expect(registerRecovery).not.toHaveBeenCalled();
});

it('연결 확인을 누를 때만 가계부와 알림을 순서대로 점검하고 중복 실행하지 않는다', async () => {
  await open(true);
  const button = screen.getByRole('button', { name: '연결 확인' });
  expect(prepareRecoveryInbox).not.toHaveBeenCalled();
  expect(probeRecoveryInbox).not.toHaveBeenCalled();
  fireEvent.click(button);
  expect(button).toBeDisabled();
  fireEvent.click(button);
  expect(prepareRecoveryInbox).toHaveBeenCalledTimes(1);
  expect(await screen.findByRole('status')).toHaveTextContent('가계부와 결제 알림 연결을 확인했습니다. 알림 설정은 그대로입니다.');
  expect(probeRecoveryInbox).toHaveBeenCalledTimes(1);
  expect(registerRecovery).not.toHaveBeenCalled();
  expect(verifyRecovery).not.toHaveBeenCalled();
  expect(forgetRecovery).not.toHaveBeenCalled();
});

it('가계부 확인이 실패하거나 세션이 바뀌면 다음 점검을 시작하지 않는다', async () => {
  await open(true);
  const button = screen.getByRole('button', { name: '연결 확인' });
  jest.mocked(prepareRecoveryInbox).mockRejectedValueOnce(new Error('private-confirm-error'));
  fireEvent.click(button);
  expect(await screen.findByRole('alert')).toHaveTextContent('연결을 확인하지 못했습니다');
  expect(document.body.innerHTML).not.toContain('private-confirm-error');
  expect(probeRecoveryInbox).not.toHaveBeenCalled();
  jest.mocked(prepareRecoveryInbox).mockImplementationOnce(async () => {
    jest.mocked(getRecoverySession).mockReturnValue({ ...scope });
  });
  await act(async () => { fireEvent.click(button); });
  expect(prepareRecoveryInbox).toHaveBeenCalledTimes(2);
  expect(probeRecoveryInbox).not.toHaveBeenCalled();
  expect(screen.queryByRole('status')).toBeNull();
});

it('알림 미지원과 확인 실패를 구분하고 비밀값이나 응답을 노출하지 않는다', async () => {
  await open(true);
  jest.mocked(probeRecoveryInbox).mockRejectedValueOnce(new Error('DEVICE_INBOX_UNSUPPORTED'))
    .mockRejectedValueOnce(new Error(code));
  const button = screen.getByRole('button', { name: '연결 확인' });
  fireEvent.click(button);
  expect(await screen.findByRole('alert')).toHaveTextContent('지원하지 않습니다');
  fireEvent.click(button);
  expect(await screen.findByRole('alert')).toHaveTextContent('연결을 확인하지 못했습니다');
  expect(document.body.innerHTML).not.toContain(code);
  expect(screen.queryByRole('status')).toBeNull();
});

it('파일 크기를 읽기 전에 제한하며 유효한 파일은 가린 채 사용하고 오류 원문을 표시하지 않는다', async () => {
  await openManual();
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
  fireEvent.click(screen.getByRole('button', { name: '연결하기' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('연결하지 못했습니다');
  expect(document.body.innerHTML).not.toContain(envelope);
  expect(document.body.innerHTML).not.toContain(code);
  expect(screen.getByLabelText('복구 정보')).toHaveValue('');
  expect(screen.getByLabelText('복구 코드')).toHaveValue('');
});

it('입력 오류는 기기로 보내지 않고 저장 후 확인 실패는 키를 덮어쓰지 않고 연결 확인한다', async () => {
  await openManual();
  fill('복구 정보', envelope);
  fill('복구 코드', 'incorrect');
  fireEvent.click(screen.getByRole('button', { name: '연결하기' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('43자');
  expect(registerRecovery).not.toHaveBeenCalled();
  fill('복구 정보', envelope);
  fill('복구 코드', code);
  jest.mocked(registerRecovery).mockRejectedValueOnce(new Error(code));
  jest.mocked(hasRecoveryKey).mockResolvedValue(true);
  fireEvent.click(screen.getByRole('button', { name: '연결하기' }));
  expect(await screen.findByRole('button', { name: '연결 확인' })).toBeEnabled();
  expect(screen.getByRole('alert')).toHaveTextContent(/확인하지 못했습니다/);
  expect(screen.queryByLabelText('복구 코드')).toBeNull();
  expect(forgetRecovery).not.toHaveBeenCalled();
});

it('삭제 확인을 취소하거나 도중에 사용자가 바뀌면 삭제하지 않는다', async () => {
  await open(true);
  const ask = async () => {
    fireEvent.click(screen.getByRole('button', { name: '연결 해제' }));
    return within(await screen.findByRole('dialog', { name: '이 기기 연결 해제' }));
  };
  const first = await ask();
  await act(async () => { fireEvent.click(first.getByRole('button', { name: '취소' })); });
  expect(forgetRecovery).not.toHaveBeenCalled();
  const second = await ask();
  jest.mocked(getRecoverySession).mockReturnValue({ ...scope, sessionGeneration: 2 });
  await act(async () => { fireEvent.click(second.getByRole('button', { name: '연결 해제' })); });
  expect(forgetRecovery).not.toHaveBeenCalled();
});

it('연결을 해제하면 다시 자동 연결되지 않는다고 안내하고 사용자가 다시 연결할 수 있다', async () => {
  await open(true);
  fireEvent.click(screen.getByRole('button', { name: '연결 해제' }));
  const dialog = await screen.findByRole('dialog', { name: '이 기기 연결 해제' });
  expect(dialog).toHaveTextContent('다시 로그인해도 자동으로 연결되지 않습니다');
  fireEvent.click(within(dialog).getByRole('button', { name: '연결 해제' }));
  expect(await screen.findByRole('button', { name: '자동 연결 재시도' })).toBeEnabled();
  expect(ensureAutomaticRecovery).not.toHaveBeenCalled();
  expect(forgetRecovery).toHaveBeenCalledWith(scope);
});

it('패널을 닫거나 재로그인하면 진행 중인 등록을 무효화한다', async () => {
  await openManual();
  jest.mocked(registerRecovery).mockReturnValueOnce(new Promise(() => {}));
  fill('복구 정보', envelope);
  fill('복구 코드', code);
  fireEvent.click(screen.getByRole('button', { name: '연결하기' }));
  const current = jest.mocked(registerRecovery).mock.calls[0][3];
  expect(current()).toBe(true);
  jest.mocked(getRecoverySession).mockReturnValue({ ...scope });
  expect(current()).toBe(false);
  jest.mocked(getRecoverySession).mockReturnValue(scope);
  fireEvent.click(toggle());
  expect(current()).toBe(false);
  fireEvent.click(toggle());
  fireEvent.click(await screen.findByRole('button', { name: '복구 파일로 연결' }));
  expect(await screen.findByLabelText('복구 코드')).toHaveValue('');
});

const invitationCode = 'A7P2B8X5';

function startInvitation() {
  let finish!: () => void;
  jest.mocked(issueDeviceInvitation).mockImplementationOnce((_scope, _signal, onCode) => {
    onCode(invitationCode, new Date(Date.now() + 300_000).toISOString());
    return new Promise<void>(resolve => { finish = resolve; });
  });
  fireEvent.click(screen.getByRole('button', { name: '새 기기 초대' }));
  expect(screen.getByText(/5분간 유효/)).toBeVisible();
  expect(issueDeviceInvitation).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '초대 코드 생성' }));
  expect(screen.getByText(invitationCode)).toBeVisible();
  expect(screen.getByText('새 기기가 연결될 때까지 이 화면을 열어 두세요.')).toBeVisible();
  expect(issueDeviceInvitation).toHaveBeenCalledTimes(1);
  return { signal: jest.mocked(issueDeviceInvitation).mock.calls[0][1], finish };
}

it('연결된 기기에서는 요청했을 때만 8자리 코드를 발급하고 승인 후 화면에서 지운다', async () => {
  await open(true);
  const { finish } = startInvitation();
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  const writeText = jest.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  try {
    fireEvent.click(screen.getByRole('button', { name: '초대 코드 복사' }));
    expect(await screen.findByText(/복사했습니다/)).toBeVisible();
    expect(writeText).toHaveBeenCalledWith(invitationCode);
  } finally {
    if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
    else Reflect.deleteProperty(navigator, 'clipboard');
  }
  await act(async () => finish());
  expect(screen.getByRole('status')).toHaveTextContent('새 기기에 연결 승인을 보냈습니다.');
  expect(screen.queryByText(invitationCode)).toBeNull();
  expect(screen.getByRole('button', { name: '새 기기 초대' })).toBeEnabled();
});

it('초대 코드는 5분이 지나면 지우고 승인 대기를 중단한다', async () => {
  await open(true);
  jest.useFakeTimers();
  try {
    const { signal, finish } = startInvitation();
    act(() => { jest.advanceTimersByTime(299_999); });
    expect(signal.aborted).toBe(false);
    act(() => { jest.advanceTimersByTime(1); });
    expect(signal.aborted).toBe(true);
    expect(screen.queryByText(invitationCode)).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent(/만료/);
    await act(async () => finish());
    expect(screen.queryByText(/연결 승인을 보냈습니다/)).toBeNull();
  } finally { jest.useRealTimers(); }
});

it.each(['취소', '설정 닫기'])('%s 시 초대를 중단하고 지연된 응답을 버린다', async action => {
  await open(true);
  const { signal, finish } = startInvitation();
  fireEvent.click(action === '취소' ? screen.getByRole('button', { name: '취소' }) : toggle());
  expect(signal.aborted).toBe(true);
  await act(async () => finish());
  expect(screen.queryByText(invitationCode)).toBeNull();
  expect(screen.queryByText(/연결 승인을 보냈습니다/)).toBeNull();
});

it('새 기기는 잘못된 코드는 거절하고 유효한 코드를 대문자로 한 번만 접수한다', async () => {
  await open();
  expect(screen.queryByRole('button', { name: '새 기기 초대' })).toBeNull();
  const button = screen.getByRole('button', { name: '연결하기' });
  fill('초대 코드', 'A7P!B8X5');
  fireEvent.click(button);
  expect(screen.getByRole('alert')).toHaveTextContent('8자리');
  expect(joinDeviceInvitation).not.toHaveBeenCalled();
  let finish!: () => void;
  jest.mocked(joinDeviceInvitation).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  fill('초대 코드', invitationCode.toLowerCase());
  fireEvent.click(button);
  expect(button).toBeDisabled();
  expect(screen.getByLabelText('초대 코드')).toHaveValue('');
  fireEvent.click(button);
  expect(joinDeviceInvitation).toHaveBeenCalledTimes(1);
  expect(joinDeviceInvitation).toHaveBeenCalledWith(scope, invitationCode, expect.any(AbortSignal));
  await act(async () => finish());
  expect(screen.getByText(/가계부에 연결되어 있습니다/)).toBeVisible();
  expect(screen.queryByLabelText('초대 코드')).toBeNull();
  expect(ensureAutomaticRecovery).not.toHaveBeenCalled();
});

it('초대 실패 원문과 코드를 숨기고 세션 교체 뒤에는 연결 결과를 표시하지 않는다', async () => {
  await open();
  const button = screen.getByRole('button', { name: '연결하기' });
  jest.mocked(joinDeviceInvitation).mockRejectedValueOnce(new Error(invitationCode));
  fill('초대 코드', invitationCode);
  fireEvent.click(button);
  expect(await screen.findByRole('alert')).toHaveTextContent('연결하지 못했습니다');
  expect(document.body.innerHTML).not.toContain(invitationCode);
  jest.mocked(joinDeviceInvitation).mockImplementationOnce(async () => {
    jest.mocked(getRecoverySession).mockReturnValue({ ...scope, sessionGeneration: 2 });
  });
  fill('초대 코드', invitationCode);
  await act(async () => { fireEvent.click(button); });
  expect(jest.mocked(joinDeviceInvitation).mock.calls[1][2].aborted).toBe(true);
  expect(screen.queryByText(/가계부에 연결되어 있습니다/)).toBeNull();
});
