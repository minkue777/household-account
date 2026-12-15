import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import ShortcutSettings from '@/components/settings/ShortcutSettings';
import { AppDialogProvider } from '@/contexts/AppDialogContext';

const mockStatus = jest.fn();
const mockIssue = jest.fn();
const mockReissue = jest.fn();
const mockRevoke = jest.fn();

jest.mock('@/features/payment-capture/application/shortcutCredentials', () => ({
  ...jest.requireActual('@/features/payment-capture/application/shortcutCredentials'),
  shortcutCredentials: {
    status: (...args: unknown[]) => mockStatus(...args),
    issue: (...args: unknown[]) => mockIssue(...args),
    reissue: (...args: unknown[]) => mockReissue(...args),
    revoke: (...args: unknown[]) => mockRevoke(...args),
  },
}));
jest.mock('@/platform/firebase/firebaseEmulatorConfig', () => ({
  ...jest.requireActual('@/platform/firebase/firebaseEmulatorConfig'),
  firebaseRuntimeProjectId: 'my-family-project',
}));

function renderSettings() {
  return render(<AppDialogProvider><ShortcutSettings /></AppDialogProvider>);
}

async function respondToReissue(choice: '재발급' | '취소') {
  fireEvent.click(await screen.findByRole('button', { name: '재발급' }));
  const dialog = await screen.findByRole('dialog', { name: '단축어 키 재발급' });
  expect(dialog).toHaveTextContent('이전 키는 즉시 사용할 수 없습니다.');
  expect(mockReissue).not.toHaveBeenCalled();
  await act(async () => {
    fireEvent.click(within(dialog).getByRole('button', { name: choice }));
  });
}

async function openNotificationGuide() {
  fireEvent.click(await screen.findByText(/카드사 앱 알림 연결/, { selector: 'summary' }));
  return screen.findByRole('link', { name: /연결 확인/ });
}

function startConnectionCheck(link: HTMLElement) {
  link.addEventListener('click', event => event.preventDefault(), { once: true });
  fireEvent.click(link);
}

describe('iPhone 결제 자동 등록 설정', () => {
  const sharedUrl = 'https://www.icloud.com/shortcuts/522229343a564c02b97a837149c583d6';
  const raw = 'hca-shortcut.v1.1cb48367-ba4b-4c47-986a-3333a0451300.' + 'a'.repeat(43);
  const issued = {
    kind: 'issued', credentialId: '1cb48367-ba4b-4c47-986a-3333a0451300', credentialVersion: 1,
    rawCredential: raw, installUrl: 'https://www.icloud.com/shortcuts/' + 'bc'.repeat(16),
    issuedAt: '2026-12-13T01:00:00Z',
  };
  const connection = `my-family-project|${raw}`;
  const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)';
  const safari = (version: string) => `${iphone} Version/${version} Mobile/15E148 Safari/604.1`;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue(safari('27.0'));
  });

  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['Safari 26', safari('26.6'), /소프트웨어 업데이트/],
    ['iOS 17', safari('17.5').replace('18_7', '17_5'), /소프트웨어 업데이트/],
    ['버전 미확인', `${iphone} Mobile/15E148`, /Safari/],
    ['브라우저 버전만 표시되는 Chrome', `${iphone} CriOS/150.0 Mobile/15E148 Safari/604.1`, /Safari/],
  ] as const)('[IOS-013] %s에서는 새 키 발급과 설치를 진행하지 않는다', async (_, ua, hint) => {
    jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue(ua);
    mockStatus.mockResolvedValue({ kind: 'notFound' });
    renderSettings();
    await waitFor(() => expect(screen.queryByText(/상태를 확인하고/)).not.toBeInTheDocument());
    expect(screen.getByText(hint)).toBeVisible();
    expect(screen.queryByRole('button', { name: /발급|복사/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(mockIssue).not.toHaveBeenCalled();
  });

  it('[IOS-013] Safari 버전이 없는 구형 홈 화면 앱에서는 키를 발급하지 않는다', async () => {
    jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue(`${iphone} Mobile/15E148`);
    const css = Object.getOwnPropertyDescriptor(window, 'CSS');
    Object.defineProperty(window, 'CSS', { configurable: true, value: { supports: () => false } });
    Object.defineProperty(navigator, 'standalone', { configurable: true, value: true });
    try {
      mockStatus.mockResolvedValue({ kind: 'notFound' });
      renderSettings();
      await waitFor(() => expect(screen.queryByText(/상태를 확인하고/)).not.toBeInTheDocument());
      expect(screen.getByText(/소프트웨어 업데이트/)).toBeVisible();
      expect(screen.queryByRole('button', { name: '키 발급 및 설치' })).not.toBeInTheDocument();
      expect(mockIssue).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(navigator, 'standalone');
      if (css) Object.defineProperty(window, 'CSS', css);
      else Reflect.deleteProperty(window, 'CSS');
    }
  });

  it('[IOS-013][IOS-016] 구버전에서 기존 연결 상태만 표시하고 재발급과 단축어 실행은 제공하지 않는다', async () => {
    jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue(safari('26.0'));
    mockStatus.mockResolvedValue({ kind: 'found', credential: {
      credentialId: issued.credentialId, status: 'active', cardNotificationStatus: 'recorded',
      cardNotificationAt: '2026-12-15T02:10:00Z',
    } });
    renderSettings();
    expect(await screen.findByText(/마지막 수신/)).toBeVisible();
    expect(screen.getByText(/카드 앱 알림 처리 확인/)).toBeVisible();
    expect(screen.queryByRole('button', { name: '재발급' })).not.toBeInTheDocument();
    expect(screen.queryByText('카드사 앱 알림 연결')).not.toBeInTheDocument();
    expect(mockReissue).not.toHaveBeenCalled();
    expect(mockRevoke).not.toHaveBeenCalled();
  });

  it.each(['27_0', '28_1'])('[IOS-013] OS 버전 %s을 제공하는 아이폰에서는 발급할 수 있다', async version => {
    jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue(iphone.replace('18_7', version));
    mockStatus.mockResolvedValue({ kind: 'notFound' });
    renderSettings();
    expect(await screen.findByRole('button', { name: '키 발급 및 설치' })).toBeEnabled();
  });

  it('[IOS-013] 공용 단축어 하나만 제공하고 발급 직후 재발급 없이 같은 연결 정보를 다시 복사한다', async () => {
    mockStatus.mockResolvedValue({ kind: 'notFound' });
    mockIssue.mockResolvedValue(issued);
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const open = jest.spyOn(window, 'open').mockImplementation(() => null);
    try {
      renderSettings();
      expect(screen.queryByRole('radio')).not.toBeInTheDocument();
      fireEvent.click(await screen.findByRole('button', { name: '키 발급 및 설치' }));
      expect(await screen.findByText('연결 정보를 복사했어요.')).toBeVisible();
      expect(writeText).toHaveBeenCalledWith(connection);
      expect(open).toHaveBeenCalledWith(sharedUrl, '_blank', 'noopener,noreferrer');
      expect(screen.getByRole('link', { name: '설치 화면 열기' })).toHaveAttribute('href', sharedUrl);
      expect(screen.queryByText(/지금만 볼 수 있어요|공유하지 마세요|직접 보기/)).not.toBeInTheDocument();
      expect(screen.queryByText('서버 전송')).not.toBeInTheDocument();
      expect(document.body.innerHTML).not.toContain(raw);
      const link = await openNotificationGuide();
      expect(decodeURIComponent(link.getAttribute('href')!)).toBe(
        'shortcuts://run-shortcut?name=가계부 결제 자동등록&input=text&text=[가계부 연결 확인]'
      );
      expect(screen.getByText('선택한 앱 알림과 ‘원’ 포함 문자(모든 발신자)')).toBeVisible();
      expect(screen.getByText('해석하지 못한 알림과 문자의 원문만')).toBeVisible();
      expect(screen.queryByRole('heading', { level: 3 })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /설명 복사/ })).not.toBeInTheDocument();
      expect(screen.queryByText('기존 단축어')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '키 복사' })).not.toBeInTheDocument();
      writeText.mockClear();
      fireEvent.click(screen.getByRole('button', { name: '연결 정보 복사' }));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith(connection));
      expect(open).toHaveBeenCalledTimes(1);
      expect(mockIssue).toHaveBeenCalledTimes(1);
      expect(mockReissue).not.toHaveBeenCalled();
    } finally {
      open.mockRestore();
    }
  });

  it.each([
    sharedUrl,
    'https://www.icloud.com/shortcuts/c3022bb4b7574c3483946f3c5a144732',
  ])('[IOS-013] 서버의 공용 링크가 %s일 때 최신 공용 설치 링크만 연다', async installUrl => {
    mockStatus.mockResolvedValue({ kind: 'found', credential: { credentialId: 'existing', credentialVersion: 2, status: 'active' } });
    mockReissue.mockResolvedValue({ ...issued, credentialVersion: 3, installUrl });
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const open = jest.spyOn(window, 'open').mockImplementation(() => null);
    try {
      renderSettings();
      expect(screen.queryByRole('radio')).not.toBeInTheDocument();
      await respondToReissue('재발급');
      await waitFor(() => expect(open).toHaveBeenCalledWith(sharedUrl, '_blank', 'noopener,noreferrer'));
      expect(mockReissue).toHaveBeenCalledWith('existing', 2);
      expect(writeText).toHaveBeenCalledWith(connection);
      expect(screen.getByRole('link', { name: '설치 화면 열기' })).toHaveAttribute('href', sharedUrl);
      expect(document.body.innerHTML).not.toContain(raw);
      expect(screen.getAllByRole('link')).toHaveLength(1);
      expect(open).toHaveBeenCalledTimes(1);
    } finally {
      open.mockRestore();
    }
  });

  it('[IOS-013] 복사 거절 시 원문을 표시하지 않고 재시도를 지원하며 인증 확인 후 복사 권한을 없앤다', async () => {
    mockStatus.mockResolvedValueOnce({ kind: 'notFound' }).mockResolvedValue({
      kind: 'found', credential: { credentialId: issued.credentialId, status: 'active', lastUsedAt: '2026-12-13T01:01:00Z' },
    });
    mockIssue.mockResolvedValue(issued);
    const writeText = jest.fn().mockRejectedValue(new Error('Clipboard denied'));
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const open = jest.spyOn(window, 'open').mockImplementation(() => null);
    try {
      renderSettings();
      expect(screen.queryByRole('radio')).not.toBeInTheDocument();
      fireEvent.click(await screen.findByRole('button', { name: '키 발급 및 설치' }));
      const copy = await screen.findByRole('button', { name: '연결 정보 복사' });
      expect(screen.getByText(/복사하지 못했어요/)).toBeVisible();
      expect(screen.queryByRole('button', { name: '직접 보기' })).not.toBeInTheDocument();
      expect(open).not.toHaveBeenCalled();
      expect(document.body.innerHTML).not.toContain(raw);
      expect(screen.getByRole('link', { name: '설치 화면 열기' })).toHaveAttribute('href', sharedUrl);
      await act(async () => { fireEvent.click(copy); });
      expect(writeText.mock.calls).toEqual([[connection], [connection]]);
      expect(screen.getByText(/복사하지 못했어요/)).toBeVisible();
      expect(document.body.innerHTML).not.toContain(raw);
      expect(copy).toBeEnabled();
      expect(mockIssue).toHaveBeenCalledTimes(1);
      expect(open).not.toHaveBeenCalled();
      startConnectionCheck(await openNotificationGuide());
      fireEvent(document, new Event('visibilitychange'));
      await screen.findByText('서버 인증을 확인했어요.');
      expect(screen.queryByRole('button', { name: '연결 정보 복사' })).not.toBeInTheDocument();
      expect(screen.queryByText(/복사하지 못했어요/)).not.toBeInTheDocument();
      expect(document.body.innerHTML).not.toContain(raw);
    } finally {
      open.mockRestore();
    }
  });

  it('[IOS-013] 키 형식이 잘못된 경우 공용 단축어에 복사하거나 설치 링크를 열지 않는다', async () => {
    mockStatus.mockResolvedValue({ kind: 'notFound' });
    mockIssue.mockResolvedValue({ ...issued, rawCredential: raw + '|extra' });
    const writeText = jest.fn();
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const open = jest.spyOn(window, 'open').mockImplementation(() => null);
    try {
      renderSettings();
      fireEvent.click(await screen.findByRole('button', { name: '키 발급 및 설치' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('연결 정보 형식');
      expect(writeText).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
      expect(screen.queryByRole('link', { name: '설치 화면 열기' })).not.toBeInTheDocument();
      expect(document.body.innerHTML).not.toContain(raw);
    } finally {
      open.mockRestore();
    }
  });

  it('활성 키가 있으면 제목 영역 오른쪽에 재발급 버튼만 표시하고 폐기·시간 정보는 숨긴다', async () => {
    mockStatus.mockResolvedValue({
      kind: 'found',
      credential: {
        credentialId: 'credential-1',
        credentialVersion: 3,
        status: 'active',
        masked: true,
        issuedAt: '2026-07-20T10:00:00+09:00',
        lastUsedAt: '2026-07-22T11:00:00+09:00',
      },
    });

    renderSettings();

    const header = screen.getByTestId('shortcut-settings-header');
    expect(await within(header).findByRole('button', { name: '재발급' })).toBeInTheDocument();
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(screen.queryByText('폐기')).not.toBeInTheDocument();
    expect(screen.queryByText(/최근 사용/)).not.toBeInTheDocument();
    expect(screen.queryByText(/발급되어 있습니다/)).not.toBeInTheDocument();
  });

  it('발급된 키가 없으면 최초 발급 및 설치 버튼을 표시한다', async () => {
    mockStatus.mockResolvedValue({ kind: 'notFound' });

    renderSettings();

    expect(
      await screen.findByRole('button', { name: '키 발급 및 설치' })
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '재발급' })).not.toBeInTheDocument();
    expect(screen.queryByText(/설치 질문|서버와 개인 키|연결 확인 대기/)).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /연결 확인/ })).not.toBeInTheDocument();
    expect(screen.getByText('iOS 27부터 지원합니다.')).toBeVisible();
    expect(screen.queryByText(/기존 단축어|공용 단축어|붙여 넣어|기존 키로/)).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('[IOS-016][IOS-017] 기존 키로 연결을 확인하고 다른 키의 사용 기록은 인증 성공으로 표시하지 않는다', async () => {
    const credential = { credentialId: 'existing', status: 'active', lastUsedAt: '2026-12-01T01:00:00Z' };
    mockStatus.mockResolvedValueOnce({ kind: 'found', credential }).mockResolvedValue({
      kind: 'found', credential: { ...credential, credentialId: 'replacement', lastUsedAt: '2026-12-02T01:00:00Z' },
    });
    renderSettings();
    const link = await openNotificationGuide();
    expect(decodeURIComponent(link.getAttribute('href')!)).toBe(
      'shortcuts://run-shortcut?name=가계부 결제 자동등록&input=text&text=[가계부 연결 확인]'
    );
    startConnectionCheck(link);
    expect(mockStatus).toHaveBeenCalledTimes(1);
    fireEvent(document, new Event('visibilitychange'));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/새 인증 요청이 없/));
    expect(mockIssue).not.toHaveBeenCalled();
    expect(mockReissue).not.toHaveBeenCalled();
    expect(mockRevoke).not.toHaveBeenCalled();
  });

  it('[IOS-016][IOS-017] 인증 링크에 연결 정보를 노출하지 않고 복귀 후 서버 인증과 카드 알림 처리를 구분한다', async () => {
    const credential = { credentialId: issued.credentialId, credentialVersion: 1, issuedAt: '2026-12-01T01:00:00Z' };
    const used = { ...credential, status: 'active', masked: true, lastUsedAt: '2026-12-01T01:01:00Z' };
    mockStatus.mockResolvedValueOnce({ kind: 'notFound' })
      .mockResolvedValueOnce({ kind: 'found', credential: used })
      .mockResolvedValue({ kind: 'found', credential: { ...used, cardNotificationStatus: 'recorded' } });
    mockIssue.mockResolvedValue(issued);
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const open = jest.spyOn(window, 'open').mockImplementation(() => null);
    const visibility = jest.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    try {
      renderSettings();
      fireEvent.click(await screen.findByRole('button', { name: '키 발급 및 설치' }));
      const link = await openNotificationGuide();
      expect(screen.getByRole('button', { name: '연결 정보 복사' })).toBeEnabled();
      expect(document.body.innerHTML).not.toContain(raw);
      expect(decodeURIComponent(link.getAttribute('href')!)).toBe(
        'shortcuts://run-shortcut?name=가계부 결제 자동등록&input=text&text=[가계부 연결 확인]'
      );
      expect(writeText).toHaveBeenCalledWith(connection);
      expect(link.getAttribute('href')).not.toContain(issued.credentialId);
      expect(link.getAttribute('href')).not.toContain('my-family-project');
      expect(screen.queryByText(/설명 복사|필터 복사|직접 만들기/)).not.toBeInTheDocument();
      startConnectionCheck(link);
      visibility.mockReturnValueOnce('hidden');
      fireEvent(document, new Event('visibilitychange'));
      expect(mockStatus).toHaveBeenCalledTimes(1);
      expect(document.body.innerHTML).not.toContain(raw);
      fireEvent(document, new Event('visibilitychange'));
      await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/서버 인증을 확인/));
      const header = screen.getByTestId('shortcut-settings-header');
      expect(header).toHaveTextContent(/카드 앱 알림 대기/);
      expect(screen.queryByText(connection)).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '연결 정보 복사' })).not.toBeInTheDocument();
      fireEvent(document, new Event('visibilitychange'));
      await waitFor(() => expect(header).toHaveTextContent(/카드 앱 알림 처리 확인/));
      expect(mockStatus).toHaveBeenCalledTimes(3);
      expect(mockIssue).toHaveBeenCalledTimes(1);
      expect(mockReissue).not.toHaveBeenCalled();
    } finally {
      visibility.mockRestore();
      open.mockRestore();
    }
  });

  it.each([
    ['unregistered', /카드 등록/],
    ['unsupported', /제목과 본문/],
    ['review', /지출 내역/],
  ])('[IOS-016] 카드 알림 상태가 %s이면 확인할 항목을 안내한다', async (cardNotificationStatus, message) => {
    mockStatus.mockResolvedValue({
      kind: 'found',
      credential: { credentialId: 'existing', status: 'active', lastUsedAt: '2026-12-01T01:00:00Z', cardNotificationStatus },
    });
    renderSettings();
    const header = screen.getByTestId('shortcut-settings-header');
    await within(header).findByRole('button', { name: '재발급' });
    expect(header).toHaveTextContent(message);
    expect(header).not.toHaveTextContent(/알림 대기|처리 확인/);
  });

  it('[T-IOS-INSTALL-001][IOS-013] 설치 화면에서 발급한 연결 정보는 재진입 후 재노출하지 않는다', async () => {
    mockStatus.mockResolvedValue({ kind: 'notFound' });
    mockIssue.mockResolvedValue(issued);
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const open = jest.spyOn(window, 'open').mockImplementation(() => null);
    try {
      const view = renderSettings();
      fireEvent.click(await screen.findByRole('button', { name: '키 발급 및 설치' }));
      expect(await screen.findByRole('button', { name: '연결 정보 복사' })).toBeEnabled();
      expect(document.body.innerHTML).not.toContain(raw);
      expect(writeText).toHaveBeenCalledWith(connection);
      await waitFor(() => expect(open).toHaveBeenCalledWith(sharedUrl, '_blank', 'noopener,noreferrer'));
      expect(screen.getByRole('link', { name: '설치 화면 열기' })).toHaveAttribute('href', sharedUrl);

      view.unmount();
      mockStatus.mockResolvedValue({ kind: 'found', credential: { credentialId: issued.credentialId, credentialVersion: 1, status: 'active' } });
      renderSettings();
      await screen.findByRole('button', { name: '재발급' });
      expect(screen.queryByText(connection)).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '연결 정보 복사' })).not.toBeInTheDocument();
      expect(screen.queryByRole('link', { name: '설치 화면 열기' })).not.toBeInTheDocument();
      expect(mockRevoke).not.toHaveBeenCalled();
    } finally {
      open.mockRestore();
    }
  });

  it('[IOS-013] Safari의 복사 요청은 탭 직후 시작하고 키가 발급되어야 설치 화면을 연다', async () => {
    mockStatus.mockResolvedValue({ kind: 'notFound' });
    let issue!: (value: unknown) => void;
    mockIssue.mockReturnValue(new Promise(resolve => { issue = resolve; }));
    const saved = Object.getOwnPropertyDescriptor(window, 'ClipboardItem');
    class Item {
      constructor(readonly content: Record<string, Promise<Blob>>) {}
    }
    Object.defineProperty(window, 'ClipboardItem', { configurable: true, value: Item });
    const write = jest.fn(async ([item]: Item[]) => { await item.content['text/plain']; });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write } });
    const open = jest.spyOn(window, 'open').mockImplementation(() => null);
    try {
      renderSettings();
      fireEvent.click(await screen.findByRole('button', { name: '키 발급 및 설치' }));
      expect(write).toHaveBeenCalledTimes(1);
      expect(open).not.toHaveBeenCalled();
      await act(async () => {
        issue(issued);
      });
      const item = write.mock.calls[0][0][0];
      const blob = await item.content['text/plain'];
      const reader = new FileReader();
      const content = new Promise(resolve => { reader.onload = () => resolve(reader.result); });
      reader.readAsText(blob);
      expect(await content).toBe(connection);
      await waitFor(() => expect(open).toHaveBeenCalledWith(sharedUrl, '_blank', 'noopener,noreferrer'));
    } finally {
      open.mockRestore();
      if (saved) Object.defineProperty(window, 'ClipboardItem', saved);
      else Reflect.deleteProperty(window, 'ClipboardItem');
    }
  });

  it('[T-IOS-INSTALL-001][IOS-013] 복사 권한 거절은 발급을 되돌리지 않고 명시적 복사와 설치 링크를 보존한다', async () => {
    mockStatus.mockResolvedValue({ kind: 'notFound' });
    mockIssue.mockResolvedValue(issued);
    const writeText = jest.fn().mockRejectedValueOnce(new Error('Clipboard denied')).mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const open = jest.spyOn(window, 'open').mockImplementation(() => null);
    try {
      renderSettings();
      fireEvent.click(await screen.findByRole('button', { name: '키 발급 및 설치' }));
      expect(await screen.findByText(/복사하지 못했어요/)).toBeVisible();
      fireEvent.click(await screen.findByRole('button', { name: '연결 정보 복사' }));
      await screen.findByText('연결 정보를 복사했어요.');
      expect(screen.queryByText(/복사하지 못했어요|직접 보기/)).not.toBeInTheDocument();
      expect(document.body.innerHTML).not.toContain(raw);
      expect(writeText).toHaveBeenLastCalledWith(connection);
      expect(screen.getByRole('link', { name: '설치 화면 열기' })).toHaveAttribute('href', sharedUrl);
      expect(open).not.toHaveBeenCalled();
      expect(mockIssue).toHaveBeenCalledTimes(1);
      expect(mockRevoke).not.toHaveBeenCalled();
    } finally {
      open.mockRestore();
    }
  });

  it('[IOS-013] 재발급을 취소하면 이미 정상 연결된 키는 변경하지 않는다', async () => {
    mockStatus.mockResolvedValue({ kind: 'found', credential: {
      credentialId: issued.credentialId, credentialVersion: 1, status: 'active', cardNotificationStatus: 'recorded',
    } });
    renderSettings();
    await respondToReissue('취소');
    expect(mockReissue).not.toHaveBeenCalled();
    expect(mockRevoke).not.toHaveBeenCalled();
    expect(screen.getByText('카드 앱 알림 처리 확인')).toBeVisible();
    expect(screen.queryByRole('button', { name: '직접 보기' })).not.toBeInTheDocument();
  });

  it('[IOS-013] 재발급 후에는 새 키만 다시 복사하며 두 키 모두 화면에 노출하지 않는다', async () => {
    const newRaw = raw.replace(issued.credentialId, '9cb48367-ba4b-4c47-986a-3333a0451300');
    mockStatus.mockResolvedValue({ kind: 'notFound' });
    mockIssue.mockResolvedValue(issued);
    mockReissue.mockResolvedValue({ ...issued, rawCredential: newRaw, credentialId: newRaw.split('.')[2], credentialVersion: 2 });
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const open = jest.spyOn(window, 'open').mockImplementation(() => null);
    try {
      renderSettings();
      fireEvent.click(await screen.findByRole('button', { name: '키 발급 및 설치' }));
      await screen.findByText('연결 정보를 복사했어요.');
      expect(document.body.innerHTML).not.toContain(raw);
      await respondToReissue('재발급');
      await waitFor(() => expect(open).toHaveBeenCalledTimes(2));
      expect(mockReissue).toHaveBeenCalledWith(issued.credentialId, 1);
      expect(writeText.mock.calls).toEqual([[connection], [`my-family-project|${newRaw}`]]);
      expect(document.body.innerHTML).not.toContain(raw);
      expect(document.body.innerHTML).not.toContain(newRaw);
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: '연결 정보 복사' })); });
      expect(writeText).toHaveBeenCalledTimes(3);
      expect(writeText).toHaveBeenLastCalledWith(`my-family-project|${newRaw}`);
      expect(screen.queryByRole('button', { name: '직접 보기' })).not.toBeInTheDocument();
      expect(document.body.innerHTML).not.toContain(raw);
      expect(document.body.innerHTML).not.toContain(newRaw);
      expect(screen.getByRole('link', { name: '설치 화면 열기' })).toHaveAttribute('href', sharedUrl);
    } finally {
      open.mockRestore();
    }
  });

  it('[T-IOS-SEC-002][IOS-013] 다른 요청에서 이미 발급했으면 상태만 재조회하고 키나 설치 화면을 다시 노출하지 않는다', async () => {
    mockStatus.mockResolvedValueOnce({ kind: 'notFound' }).mockResolvedValue({
      kind: 'found', credential: { credentialId: 'existing', credentialVersion: 2, status: 'active' },
    });
    mockIssue.mockResolvedValue({ kind: 'alreadyIssued', credentialId: 'existing', credentialVersion: 2 });
    renderSettings();
    fireEvent.click(await screen.findByRole('button', { name: '키 발급 및 설치' }));
    await screen.findByText('이미 발급된 키는 다시 복사할 수 없습니다. 필요하면 재발급해 주세요.');
    expect(screen.queryByRole('link', { name: '설치 화면 열기' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '재발급' })).toBeInTheDocument();
    expect(mockStatus).toHaveBeenCalledTimes(2);
  });
});
