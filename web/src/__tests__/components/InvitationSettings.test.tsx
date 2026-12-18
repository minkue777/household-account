import { act, fireEvent, render, screen } from '@testing-library/react';
import SettingsPage from '@/app/settings/page';
import {
  clearClientSessionScope, requireClientSessionScope, setClientSessionScope, setClientSessionWriteBlocked, type ClientSessionScope,
} from '@/composition/clientSessionScope';
import { householdCommands } from '@/features/access-household/application/householdCommands';
import { ensureAutomaticRecovery } from '@/platform/privacy/automaticRecovery';
import { RECOVERY_CHANGE_EVENT, recoveryStatus } from '@/platform/privacy/recoveryMarker';
import { issueDeviceInvitation, joinDeviceInvitation } from '@/platform/privacy/deviceInvitation';
import { checkStoredConnection, getRecoverySession, hasRecoveryKey } from '@/platform/privacy/recoverySession';
import { AndroidBridge } from '@/lib/bridges/androidBridge';

jest.mock('@/platform/privacy/automaticRecovery', () => ({ ensureAutomaticRecovery: jest.fn() }));
jest.mock('@/platform/privacy/deviceInvitation', () => ({
  issueDeviceInvitation: jest.fn(), joinDeviceInvitation: jest.fn(),
}));
jest.mock('@/platform/privacy/recoveryMarker', () => ({
  ...jest.requireActual('@/platform/privacy/recoveryMarker'), recoveryStatus: jest.fn(),
}));
jest.mock('@/platform/privacy/recoverySession', () => ({
  checkStoredConnection: jest.fn(), getRecoverySession: jest.fn(), hasRecoveryKey: jest.fn(),
}));
jest.mock('@/features/access-household/application/householdCommands', () => ({
  householdCommands: { createInvitation: jest.fn() },
}));
const mockHousehold = jest.fn();
jest.mock('@/contexts/HouseholdContext', () => ({ useHousehold: () => mockHousehold() }));
jest.mock('@/contexts/CategoryContext', () => ({ useCategoryContext: () => ({ isLoading: false }) }));
jest.mock('@/components/NotificationSettings', () => () => null);
jest.mock('@/lib/bridges/androidBridge', () => ({ AndroidBridge: { isAvailable: jest.fn(), getAppVersion: jest.fn() } }));
jest.mock('@/lib/pushNotificationService', () => ({ isIOS: () => false }));
jest.mock('@/components/settings', () => ({
  CardSettings: () => null, CategorySettings: () => null, MerchantRuleSettings: () => null,
  RecurringExpenseSettings: () => null, ShortcutSettings: () => null, QuickEditOverlaySettings: () => null,
  InvitationSettings: jest.requireActual('@/components/settings/InvitationSettings').default,
}));

const enabled = {
  householdKey: 'home', household: { id: 'home', devicePilot: true }, currentMember: { id: 'member' },
  isAuthenticated: true, isSessionVerified: true, adminHouseholdView: null,
};
let scope: ClientSessionScope;
const buttonNamed = (name: string) => screen.getByRole('button', { name });
const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

beforeEach(() => {
  jest.resetAllMocks();
  mockHousehold.mockReturnValue(enabled);
  setClientSessionScope({ householdId: 'home', memberId: 'member', principalUid: 'user', sessionGeneration: 1, accessMode: 'member' });
  scope = requireClientSessionScope();
  jest.mocked(getRecoverySession).mockImplementation(requireClientSessionScope);
  jest.mocked(hasRecoveryKey).mockResolvedValue(false);
  jest.mocked(recoveryStatus).mockResolvedValue('absent');
  jest.mocked(householdCommands.createInvitation).mockResolvedValue({
    invitationCode: 'T5SMR6BN', expiresAt: new Date(Date.now() + 300_000).toISOString(),
  });
});

afterEach(clearClientSessionScope);

it('본인 휴대폰에서 버전을 누른 경우에만 저장 여부를 검사하며 연결이나 초대를 시작하지 않는다', async () => {
  jest.mocked(AndroidBridge.isAvailable).mockReturnValue(true);
  jest.mocked(AndroidBridge.getAppVersion).mockResolvedValue('2.1.0');
  jest.mocked(checkStoredConnection).mockResolvedValueOnce('missing').mockResolvedValueOnce('new')
    .mockRejectedValueOnce(new Error('private details'));
  const view = render(<SettingsPage />);
  const button = await screen.findByRole('button', { name: /현재 앱 버전/ });
  expect(checkStoredConnection).not.toHaveBeenCalled();
  for (const result of [/저장된 연결 정보가 없습니다/, /이번에 새로 연결/, /확인하지 못했습니다/]) {
    fireEvent.click(button);
    expect(await screen.findByText(result)).toBeVisible();
    expect(screen.queryByText(/카테고리를 열었습니다|private details/)).toBeNull();
  }
  expect(checkStoredConnection).toHaveBeenCalledWith(scope);
  expect(ensureAutomaticRecovery).not.toHaveBeenCalled();
  expect(issueDeviceInvitation).not.toHaveBeenCalled();
  mockHousehold.mockReturnValue({ ...enabled, adminHouseholdView: {} });
  view.rerender(<SettingsPage />);
  expect(screen.queryByRole('button', { name: /현재 앱 버전/ })).toBeNull();
  expect(screen.queryByText(/확인하지 못했습니다/)).toBeNull();
});

function chooseInvitation() {
  expect(screen.getByText('가구원 초대')).toBeVisible();
  expect(screen.queryByText(/이 기기 관리/)).toBeNull();
  fireEvent.click(buttonNamed('코드 생성'));
  expect(buttonNamed('새 가구원 초대')).toBeEnabled();
  expect(buttonNamed('기존 가구원 연결')).toBeEnabled();
  expect(householdCommands.createInvitation).not.toHaveBeenCalled();
  expect(hasRecoveryKey).not.toHaveBeenCalled();
}

async function open(saved = false) {
  jest.mocked(hasRecoveryKey).mockResolvedValue(saved);
  const view = render(<SettingsPage />);
  chooseInvitation();
  fireEvent.click(buttonNamed('기존 가구원 연결'));
  await screen.findByRole('button', { name: saved ? '초대 코드 생성' : '연결하기' });
  expect(hasRecoveryKey).toHaveBeenCalledWith(scope);
  expect(householdCommands.createInvitation).not.toHaveBeenCalled();
  expect(document.body.textContent).not.toMatch(/이 기기 관리|복구 정보|복구 코드|복구 파일|암호화/);
  return view;
}

it.each([
  { isAuthenticated: false }, { isSessionVerified: false }, { adminHouseholdView: {} }, { currentMember: null },
  { currentMember: { id: 'other' } }, { household: { id: 'other', devicePilot: true } },
])('권한이 없는 시범 가구 세션에서는 어느 초대도 발급할 수 없다 %p', change => {
  mockHousehold.mockReturnValue({ ...enabled, ...change });
  render(<SettingsPage />);
  expect(buttonNamed('코드 생성')).toBeDisabled();
  fireEvent.click(buttonNamed('코드 생성'));
  expect(screen.queryByRole('button', { name: '기존 가구원 연결' })).toBeNull();
  expect(householdCommands.createInvitation).not.toHaveBeenCalled();
  expect(hasRecoveryKey).not.toHaveBeenCalled();
  expect(issueDeviceInvitation).not.toHaveBeenCalled();
});

it('세션이 없거나 읽기 전용 또는 쓰기 차단 상태이면 초대를 열 수 없다', () => {
  setClientSessionWriteBlocked(scope, true);
  const view = render(<SettingsPage />);
  expect(buttonNamed('코드 생성')).toBeDisabled();
  setClientSessionScope({ ...scope, accessMode: 'administrator-readonly' });
  view.rerender(<SettingsPage />);
  expect(buttonNamed('코드 생성')).toBeDisabled();
  clearClientSessionScope();
  view.rerender(<SettingsPage />);
  expect(buttonNamed('코드 생성')).toBeDisabled();
  expect(hasRecoveryKey).not.toHaveBeenCalled();
});

it.each([true, false])('새 가구원 초대는 기기 연결 요청 없이 가입 코드만 발급한다 (시범 가구 %s)', async pilot => {
  if (!pilot) mockHousehold.mockReturnValue({ ...enabled, household: { id: 'home' } });
  render(<SettingsPage />);
  if (pilot) {
    chooseInvitation();
    fireEvent.click(buttonNamed('새 가구원 초대'));
  } else {
    fireEvent.click(buttonNamed('코드 생성'));
    expect(screen.queryByRole('button', { name: '기존 가구원 연결' })).toBeNull();
  }
  expect(await screen.findByText('T5SMR6BN')).toBeVisible();
  expect(householdCommands.createInvitation).toHaveBeenCalledTimes(1);
  expect(householdCommands.createInvitation).toHaveBeenCalledWith('home');
  expect(hasRecoveryKey).not.toHaveBeenCalled();
  expect(issueDeviceInvitation).not.toHaveBeenCalled();
});

it('코드 입력 중 자동 연결이 끝나면 입력창을 닫고 초대 가능한 상태로 갱신한다', async () => {
  await open();
  fill('초대 코드', 'ABCD');
  jest.mocked(hasRecoveryKey).mockResolvedValue(true);
  act(() => { window.dispatchEvent(new Event(RECOVERY_CHANGE_EVENT)); });
  expect(await screen.findByRole('button', { name: '초대 코드 생성' })).toBeEnabled();
  expect(screen.queryByLabelText('초대 코드')).toBeNull();
  expect(ensureAutomaticRecovery).not.toHaveBeenCalled();
  expect(joinDeviceInvitation).not.toHaveBeenCalled();
  expect(issueDeviceInvitation).not.toHaveBeenCalled();
});

it('연결을 해제했던 기기만 기존 가구원 연결을 선택했을 때 한 번 재시도하고 저장을 확인한다', async () => {
  jest.mocked(recoveryStatus).mockResolvedValue('removed');
  jest.mocked(ensureAutomaticRecovery).mockImplementationOnce(async () => {
    jest.mocked(hasRecoveryKey).mockResolvedValue(true);
  });
  render(<SettingsPage />);
  chooseInvitation();
  expect(ensureAutomaticRecovery).not.toHaveBeenCalled();
  fireEvent.click(buttonNamed('기존 가구원 연결'));
  expect(await screen.findByRole('button', { name: '초대 코드 생성' })).toBeEnabled();
  expect(ensureAutomaticRecovery).toHaveBeenCalledTimes(1);
  expect(ensureAutomaticRecovery).toHaveBeenCalledWith(scope, true);
  expect(hasRecoveryKey).toHaveBeenCalledTimes(2);
  expect(screen.queryByLabelText('초대 코드')).toBeNull();
});

it('자동 재연결 후에도 저장된 키가 없으면 직접 코드로 연결할 수 있다', async () => {
  jest.mocked(recoveryStatus).mockResolvedValue('removed');
  jest.mocked(ensureAutomaticRecovery).mockRejectedValueOnce(new Error('enrollment-closed'));
  await open();
  expect(ensureAutomaticRecovery).toHaveBeenCalledTimes(1);
  expect(buttonNamed('연결하기')).toBeEnabled();
  expect(screen.queryByRole('button', { name: '초대 코드 생성' })).toBeNull();
  expect(document.body.textContent).not.toContain('enrollment-closed');
});

it('저장 상태를 확인할 수 없으면 발급과 입력을 모두 막고 내부 오류는 숨긴다', async () => {
  jest.mocked(hasRecoveryKey).mockRejectedValueOnce(new Error('private-storage-error'));
  render(<SettingsPage />);
  chooseInvitation();
  fireEvent.click(buttonNamed('기존 가구원 연결'));
  expect(await screen.findByRole('alert')).toHaveTextContent('연결을 확인하지 못했습니다');
  expect(document.body.textContent).not.toContain('private-storage-error');
  expect(screen.queryByLabelText('초대 코드')).toBeNull();
  expect(screen.queryByRole('button', { name: '초대 코드 생성' })).toBeNull();
  expect(ensureAutomaticRecovery).not.toHaveBeenCalled();
});

const invitationCode = 'A7P2B8X5';

function startInvitation() {
  let finish!: () => void;
  jest.mocked(issueDeviceInvitation).mockImplementationOnce((_scope, _signal, onCode) => {
    onCode(invitationCode, new Date(Date.now() + 300_000).toISOString());
    return new Promise<void>(resolve => { finish = resolve; });
  });
  expect(screen.getByText(/코드는 5분간 유효/)).toBeVisible();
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
  expect(screen.queryByRole('button', { name: '초대 코드 복사' })).toBeNull();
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

it.each(['취소', '닫기', '화면 이탈'])('%s 시 초대를 중단하고 지연된 응답을 버린다', async action => {
  await open(true);
  const { signal, finish } = startInvitation();
  if (action === '화면 이탈') fireEvent(window, new Event('pagehide'));
  else fireEvent.click(buttonNamed(action));
  expect(signal.aborted).toBe(true);
  await act(async () => finish());
  expect(screen.queryByText(invitationCode)).toBeNull();
  expect(screen.queryByText(/연결 승인을 보냈습니다/)).toBeNull();
});

it('새 기기는 잘못된 코드는 거절하고 유효한 코드를 대문자로 한 번만 접수한다', async () => {
  await open();
  expect(screen.queryByRole('button', { name: '초대 코드 생성' })).toBeNull();
  const button = screen.getByRole('button', { name: '연결하기' });
  for (const invalid of ['A7P!B8X5', 'A7P2B8X', 'A7PIB8X5', 'A7POB8X5', 'A7P0B8X5', 'A7P1B8X5']) {
    fill('초대 코드', invalid);
    fireEvent.click(button);
    expect(screen.getByRole('alert')).toHaveTextContent('8자리');
    expect(joinDeviceInvitation).not.toHaveBeenCalled();
  }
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
  expect(screen.getByText(/가계부에 연결되었습니다/)).toBeVisible();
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
    setClientSessionScope({ ...scope, sessionGeneration: 2 });
  });
  fill('초대 코드', invitationCode);
  await act(async () => { fireEvent.click(button); });
  expect(jest.mocked(joinDeviceInvitation).mock.calls[1][2].aborted).toBe(true);
  expect(screen.queryByText(/가계부에 연결되었습니다/)).toBeNull();
});

it('초대 대기 중 회원이 바뀌면 코드를 지우고 이전 회원의 승인 응답을 무시한다', async () => {
  const view = await open(true);
  const { signal, finish } = startInvitation();
  setClientSessionScope({ ...scope, memberId: 'member2', principalUid: 'user2', sessionGeneration: 2 });
  mockHousehold.mockReturnValue({ ...enabled, currentMember: { id: 'member2' } });
  view.rerender(<SettingsPage />);
  expect(signal.aborted).toBe(true);
  expect(screen.queryByText(invitationCode)).toBeNull();
  await act(async () => finish());
  expect(screen.queryByText(/연결 승인을 보냈습니다/)).toBeNull();
  expect(buttonNamed('코드 생성')).toBeEnabled();
});

it('코드로 연결하다 닫은 경우 진행 중인 요청을 취소하고 늦은 성공과 입력값을 남기지 않는다', async () => {
  await open();
  let finish!: () => void;
  jest.mocked(joinDeviceInvitation).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  fill('초대 코드', invitationCode);
  fireEvent.click(buttonNamed('연결하기'));
  const signal = jest.mocked(joinDeviceInvitation).mock.calls[0][2];
  expect(signal.aborted).toBe(false);
  fireEvent.click(buttonNamed('닫기'));
  expect(signal.aborted).toBe(true);
  await act(async () => finish());
  expect(screen.queryByText(/가계부에 연결되었습니다/)).toBeNull();
  fireEvent.click(buttonNamed('코드 생성'));
  fireEvent.click(buttonNamed('기존 가구원 연결'));
  expect(await screen.findByLabelText('초대 코드')).toHaveValue('');
});
