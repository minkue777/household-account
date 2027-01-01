import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import ShortcutSettings from '@/components/settings/ShortcutSettings';
import { AppDialogProvider } from '@/contexts/AppDialogContext';
import { HouseholdCommandError } from '@/platform/functions-api';

const mockQuery = jest.fn();
const mockCommand = jest.fn();
jest.mock('@/composition/webCommandRuntime', () => ({
  getHouseholdCommandClient: () => ({ execute: mockCommand }),
}));
jest.mock('@/composition/webQueryRuntime', () => ({
  getHouseholdQueryClient: () => ({ execute: mockQuery }),
}));
jest.mock('@/platform/firebase/firebaseEmulatorConfig', () => ({
  ...jest.requireActual('@/platform/firebase/firebaseEmulatorConfig'),
  firebaseRuntimeProjectId: 'my-family-project',
}));

const installUrl = 'https://www.icloud.com/shortcuts/45c918283bd94f3184c85ad15580a4e2';
const originalUrl = process.env.NEXT_PUBLIC_SHORTCUT_AUTO_INSTALL_URL;
const current = { kind: 'found', credential: { credentialId: 'existing', credentialVersion: 3, status: 'active' } };
const code = 'hca-link.v1.' + 'a'.repeat(43);
const launched: string[] = [];
const writeText = jest.fn();

function renderSettings() {
  return render(<AppDialogProvider><ShortcutSettings /></AppDialogProvider>);
}

beforeEach(() => {
  writeText.mockClear();
  process.env.NEXT_PUBLIC_SHORTCUT_AUTO_INSTALL_URL = installUrl;
  mockQuery.mockReset().mockResolvedValue({ kind: 'notFound' });
  mockCommand.mockReset().mockResolvedValue({
    kind: 'prepared', code, expiresAt: new Date(Date.now() + 120_000).toISOString(),
  });
  launched.length = 0;
  jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    launched.push(this.href);
  });
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText, write: writeText } });
});

afterEach(() => {
  jest.restoreAllMocks();
  expect(writeText).not.toHaveBeenCalled();
  if (originalUrl === undefined) delete process.env.NEXT_PUBLIC_SHORTCUT_AUTO_INSTALL_URL;
  else process.env.NEXT_PUBLIC_SHORTCUT_AUTO_INSTALL_URL = originalUrl;
});

it('새 설치 링크로 이동할 때는 인증을 변경하지 않고 자동 연결을 누를 때만 단축어로 일회용 코드를 넘긴다', async () => {
  renderSettings();
  const connect = await screen.findByRole('button', { name: '자동 연결' });
  expect(screen.getByRole('link', { name: '단축어 설치' })).toHaveAttribute('href', installUrl);
  const guide = screen.getByText('카드사 앱 알림 연결');
  expect(guide.closest('details')?.querySelector('img')).toBeNull();
  fireEvent.click(guide);
  const instructions = await screen.findByRole('list');
  expect(within(instructions).getAllByRole('img').map(image => image.getAttribute('src'))).toEqual([
    '/guide/ios-hold.jpg', '/guide/ios-edit.jpg', '/guide/ios-trigger.jpg', '/guide/ios-enabled.jpg',
  ]);
  expect(instructions).toHaveTextContent(/길게 누르세요.*편집.*파란 화살표.*자동화를 켜세요/);
  expect(guide.closest('details')).toHaveTextContent(/가계부로 돌아와 자동 연결.*확인.*단축어가 연결됐어요/);
  expect(guide.closest('details')).not.toHaveTextContent(/Safari|홈 화면에 추가|PWA/);
  expect(screen.getByText(/같은 이름의 단축어가/)).toHaveTextContent('대치');
  expect(screen.queryByText(/메시지 조건/)).toBeNull();
  expect(screen.queryByText(/키 발급|복사/)).toBeNull();
  fireEvent.click(guide);
  await waitFor(() => expect(instructions).not.toBeInTheDocument());
  expect(mockCommand).not.toHaveBeenCalled();
  fireEvent.click(connect);
  const open = await screen.findByRole('button', { name: '단축어 열기' });
  expect(mockCommand.mock.calls).toEqual([['shortcut.prepare-connection.v1', {}]]);
  // 설치 링크의 iCloud name 원문입니다. 한글이 같아 보여도 URL 바이트가 달라집니다.
  const installedName = '\u1100\u1161\u1100\u1168\u1107\u116e \u1100\u1167\u11af\u110c\u1166 \u110c\u1161\u1103\u1169\u11bc\u1103\u1173\u11bc\u1105\u1169\u11a8';
  expect(launched).toEqual([`shortcuts://run-shortcut?name=${encodeURIComponent(installedName)}&input=text&text=${code}`]);
  expect(document.body.innerHTML).not.toContain(code);
  expect(screen.queryByText('단축어가 연결됐어요.')).toBeNull();

  // 최초 전환이 차단됐을 때 재시도는 사용자 탭 안에서 동기 실행해야 합니다.
  fireEvent.click(open);
  expect(launched).toEqual([launched[0], launched[0]]);
  expect(mockCommand).toHaveBeenCalledTimes(1);
  mockQuery.mockResolvedValue({ ...current, credential: { ...current.credential, lastUsedAt: new Date().toISOString() } });
  await act(async () => { fireEvent(document, new Event('visibilitychange')); });
  expect(screen.getByText('단축어가 연결됐어요.')).toBeVisible();
  expect(screen.getByRole('button', { name: '다시 연결' })).toBeEnabled();
  expect(mockQuery).toHaveBeenCalledTimes(2);
});

it('새 키만 발급되고 저장값으로 인증하지 못했으면 연결 성공으로 표시하지 않는다', async () => {
  renderSettings();
  fireEvent.click(await screen.findByRole('button', { name: '자동 연결' }));
  await screen.findByRole('button', { name: '단축어 열기' });
  mockQuery.mockResolvedValue(current);
  await act(async () => { fireEvent(document, new Event('visibilitychange')); });
  expect(screen.queryByText('단축어가 연결됐어요.')).toBeNull();
  expect(screen.getByRole('alert')).toHaveTextContent('연결을 완료하지 못했어요.');
});

it('기존 사용자에게 다시 연결할지 묻고 기존 인증이 그대로라면 성공으로 표시하지 않는다', async () => {
  mockQuery.mockResolvedValue(current);
  renderSettings();
  const connect = await screen.findByRole('button', { name: '다시 연결' });
  fireEvent.click(connect);
  const cancel = await screen.findByRole('dialog', { name: '단축어 다시 연결' });
  await act(async () => { fireEvent.click(within(cancel).getByRole('button', { name: '취소' })); });
  expect(mockCommand).not.toHaveBeenCalled();
  fireEvent.click(connect);
  const confirm = await screen.findByRole('dialog', { name: '단축어 다시 연결' });
  fireEvent.click(within(confirm).getByRole('button', { name: '다시 연결' }));
  await screen.findByRole('button', { name: '단축어 열기' });
  expect(mockCommand.mock.calls).toEqual([['shortcut.prepare-connection.v1', {
    currentCredentialId: 'existing', expectedVersion: 3,
  }]]);
  await act(async () => { fireEvent(window, new Event('pageshow')); });
  expect(screen.getByRole('alert')).toHaveTextContent('연결을 완료하지 못했어요.');
  expect(screen.getByRole('alert')).toHaveTextContent('가계부 결제 자동등록');
  expect(screen.queryByText('단축어가 연결됐어요.')).toBeNull();
  expect(screen.getByRole('button', { name: '다시 연결' })).toBeEnabled();
});

it.each([
  { kind: 'alreadyPrepared' },
  { kind: 'prepared', code, expiresAt: '2000-01-01T00:00:00Z' },
  { kind: 'prepared', code: 'hca-shortcut.v1.private', expiresAt: '2099-01-01T00:00:00Z' },
  { kind: 'prepared', code: code + '&input=clipboard', expiresAt: '2099-01-01T00:00:00Z' },
])('중복·기한 만료·잘못된 응답은 단축어에 전달하지 않고 재시도할 수 있다 %#', async result => {
  mockCommand.mockResolvedValueOnce(result);
  renderSettings();
  fireEvent.click(await screen.findByRole('button', { name: '자동 연결' }));
  await screen.findByRole('alert');
  expect(launched).toHaveLength(0);
  expect(screen.getByRole('button', { name: '자동 연결' })).toBeEnabled();
});

it('결과를 기다리다가 설정을 닫으면 다른 화면에서 단축어를 실행하지 않는다', async () => {
  let resolve!: (value: unknown) => void;
  mockCommand.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  const settings = renderSettings();
  fireEvent.click(await screen.findByRole('button', { name: '자동 연결' }));
  expect(screen.getByRole('button', { name: '연결 중...' })).toBeDisabled();
  settings.unmount();
  await act(async () => { resolve({ kind: 'prepared', code, expiresAt: '2099-01-01T00:00:00Z' }); });
  expect(launched).toHaveLength(0);
});

it('다른 기기에서 먼저 연결하면 최신 상태를 다시 받아 기존 연결을 덮어쓰지 않는다', async () => {
  mockCommand.mockRejectedValueOnce(new HouseholdCommandError('CREDENTIAL_VERSION_MISMATCH', '재발급됨'));
  mockQuery.mockResolvedValueOnce({ kind: 'notFound' }).mockResolvedValue(current);
  renderSettings();
  fireEvent.click(await screen.findByRole('button', { name: '자동 연결' }));
  await screen.findByRole('alert');
  expect(screen.getByRole('button', { name: '다시 연결' })).toBeEnabled();
  expect(mockQuery).toHaveBeenCalledTimes(2);
  expect(launched).toHaveLength(0);
});

it('차단된 전환을 늦게 재시도하면 만료된 코드를 다시 실행하지 않는다', async () => {
  const now = Date.now();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
  renderSettings();
  fireEvent.click(await screen.findByRole('button', { name: '자동 연결' }));
  const open = await screen.findByRole('button', { name: '단축어 열기' });
  clock.mockReturnValue(now + 150_000);
  const fresh = code.replace(/a{43}/, 'b'.repeat(43));
  mockCommand.mockResolvedValueOnce({ kind: 'prepared', code: fresh, expiresAt: new Date(now + 270_000).toISOString() });
  await act(async () => { fireEvent.click(open); });
  expect(launched.map(url => new URL(url).searchParams.get('text'))).toEqual([code, fresh]);
});
