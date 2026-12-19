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

// iCloud 공유본은 이름만 자모로 분리되어 있고 연결 확인 입력은 완성형입니다.
const sharedCheckUrl = `shortcuts://run-shortcut?name=${'가계부 결제 자동등록'.normalize('NFD')}&input=text&text=[가계부 연결 확인]`;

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
  });

  afterEach(() => jest.restoreAllMocks());

  it('[IOS-013][IOS-016] 구버전에서도 기존 연결 상태와 재발급·연결 확인을 제공한다', async () => {
    jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue(safari('26.0'));
    mockStatus.mockResolvedValue({ kind: 'found', credential: {
      credentialId: issued.credentialId, status: 'active', cardNotificationStatus: 'recorded',
      cardNotificationAt: '2026-12-15T02:10:00Z',
    } });
    renderSettings();
    expect(await screen.findByText(/마지막 수신/)).toBeVisible();
    expect(screen.getByText(/카드 앱 알림 처리 확인/)).toBeVisible();
    expect(screen.getByRole('button', { name: '재발급' })).toBeEnabled();
    expect(await openNotificationGuide()).toBeVisible();
    expect(mockReissue).not.toHaveBeenCalled();
    expect(mockRevoke).not.toHaveBeenCalled();
  });

  it.each([
    ['iOS 17', safari('17.5').replace('18_7', '17_5')],
    ['Safari 26', safari('26.6')],
    ['버전 미확인', `${iphone} Mobile/15E148`],
    ['Chrome', `${iphone} CriOS/150.0 Mobile/15E148 Safari/604.1`],
    ['Safari 27', safari('27.0')],
    ['iOS 28', iphone.replace('18_7', '28_1')],
  ])('[IOS-013] %s에서도 안내만 표시하고 발급·설치와 재복사를 허용한다', async (_, ua) => {
    jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue(ua);
    mockStatus.mockResolvedValue({ kind: 'notFound' });
    mockIssue.mockResolvedValue(issued);
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const open = jest.spyOn(window, 'open').mockImplementation(() => null);
    try {
      renderSettings();
      expect(screen.queryByRole('radio')).not.toBeInTheDocument();
      const install = await screen.findByRole('button', { name: '키 발급 및 설치' });
      expect(screen.getByText('iOS 27 이상인지 확인해 주세요.')).toBeVisible();
      expect(screen.queryByText(/소프트웨어 업데이트|Safari에서 다시/)).not.toBeInTheDocument();
      expect(install).toBeEnabled();
      fireEvent.click(install);
      expect(await screen.findByText('연결 정보를 복사했어요.')).toBeVisible();
      expect(screen.getByText(/첫 ‘텍스트’에 SETUP이 남아 있으면 복사한 연결 정보 한 줄로 바꾸세요/)).toBeVisible();
      expect(writeText).toHaveBeenCalledWith(connection);
      expect(open).toHaveBeenCalledWith(sharedUrl, '_blank', 'noopener,noreferrer');
      expect(screen.getByRole('link', { name: '설치 화면 열기' })).toHaveAttribute('href', sharedUrl);
      expect(screen.queryByText(/지금만 볼 수 있어요|공유하지 마세요|직접 보기/)).not.toBeInTheDocument();
      expect(screen.queryByText('서버 전송')).not.toBeInTheDocument();
      expect(document.body.innerHTML).not.toContain(raw);
      const link = await openNotificationGuide();
      expect(decodeURIComponent(link.getAttribute('href')!)).toBe(sharedCheckUrl);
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

  it('복귀 이벤트가 겹쳐도 한 번만 읽고 다음 복귀 후 도착한 과거 응답은 무시한다', async () => {
    const current = { kind: 'found', credential: { credentialId: 'existing', credentialVersion: 2, status: 'active' } };
    let finish!: (value: unknown) => void;
    mockStatus.mockResolvedValueOnce(current)
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce({ kind: 'notFound' });
    const visibility = jest.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const change = () => fireEvent(document, new Event('visibilitychange'));
    try {
      renderSettings();
      await screen.findByRole('button', { name: '재발급' });
      change();
      change();
      expect(mockStatus).toHaveBeenCalledTimes(2);
      visibility.mockReturnValue('hidden');
      change();
      visibility.mockReturnValue('visible');
      change();
      await screen.findByRole('button', { name: '키 발급 및 설치' });
      await act(async () => { finish(current); });
      expect(screen.getByRole('button', { name: '키 발급 및 설치' })).toBeInTheDocument();
      expect(mockStatus).toHaveBeenCalledTimes(3);
    } finally {
      visibility.mockRestore();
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
    expect(screen.getByText('iOS 27 이상인지 확인해 주세요.')).toBeVisible();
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
    expect(decodeURIComponent(link.getAttribute('href')!)).toBe(sharedCheckUrl);
    startConnectionCheck(link);
    expect(mockStatus).toHaveBeenCalledTimes(1);
    fireEvent(document, new Event('visibilitychange'));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/새 인증 요청이 없/));
    expect(mockIssue).not.toHaveBeenCalled();
    expect(mockReissue).not.toHaveBeenCalled();
    expect(mockRevoke).not.toHaveBeenCalled();
  });

  it('[IOS-017] 공유본을 찾지 못하면 직접 입력한 이름으로도 같은 자격의 연결을 확인한다', async () => {
    jest.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const credential = { credentialId: issued.credentialId, status: 'active' };
    mockStatus.mockResolvedValue({ kind: 'found', credential });
    renderSettings();
    const link = await openNotificationGuide();
    expect(screen.queryByRole('link', { name: '다른 이름 형식으로 확인' })).toBeNull();
    jest.useFakeTimers();
    try {
      startConnectionCheck(link);
      await act(async () => { fireEvent(document, new Event('visibilitychange')); });
      await act(async () => { await jest.advanceTimersByTimeAsync(2500); });
      const missing = screen.getByRole('status');
      expect(link.nextElementSibling).toBe(missing);
      expect(missing).toHaveTextContent('새 인증 요청이 없어요.');
      expect(missing).toHaveTextContent(/첫 ‘텍스트’에 SETUP이 남아 있으면 복사한 연결 정보 한 줄로 바꾸세요/);
      expect(missing).toHaveTextContent(/다시 조회할 수 없어요. 연결 정보가 없을 때만 재발급하세요/);
      const help = screen.getByRole('button', { name: '단축어를 찾지 못했나요?' });
      fireEvent.click(help);
      expect(help).toHaveAttribute('aria-expanded', 'false');
      expect(missing).toBeVisible();
      fireEvent.click(help);
      const retry = screen.getByRole('link', { name: '다른 이름 형식으로 확인' });
      expect(decodeURIComponent(retry.getAttribute('href')!)).toBe(
        'shortcuts://run-shortcut?name=가계부 결제 자동등록&input=text&text=[가계부 연결 확인]'
      );
      mockStatus.mockResolvedValue({ kind: 'found', credential: { ...credential, lastUsedAt: '2026-12-19T08:00:00Z' } });
      startConnectionCheck(retry);
      expect(retry).toBeVisible();
      expect(screen.getByRole('status')).toHaveTextContent('단축어 실행 후 가계부로 돌아오세요.');
      await act(async () => { fireEvent(document, new Event('visibilitychange')); });
      expect(screen.getByRole('status')).toHaveTextContent('서버 인증을 확인했어요.');
      expect(screen.queryByText(/SETUP/)).toBeNull();
      expect(screen.queryByRole('link', { name: '다른 이름 형식으로 확인' })).toBeNull();
      expect(mockReissue).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('[IOS-017] 방금 발급한 정보가 남아 있으면 미수신 때 재발급 대신 복사를 안내한다', async () => {
    const { credentialId, credentialVersion } = issued;
    mockStatus.mockResolvedValueOnce({ kind: 'notFound' }).mockResolvedValue({
      kind: 'found', credential: { credentialId, credentialVersion, status: 'active' },
    });
    mockIssue.mockResolvedValue(issued);
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    jest.spyOn(window, 'open').mockImplementation(() => null);
    jest.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    renderSettings();
    fireEvent.click(await screen.findByRole('button', { name: '키 발급 및 설치' }));
    await screen.findByText('연결 정보를 복사했어요.');
    const link = await openNotificationGuide();
    jest.useFakeTimers();
    try {
      startConnectionCheck(link);
      await act(async () => { fireEvent(document, new Event('visibilitychange')); });
      await act(async () => { await jest.advanceTimersByTimeAsync(2500); });
      const result = screen.getByRole('status');
      expect(result).toHaveTextContent(/SETUP/);
      expect(result).toHaveTextContent('‘연결 정보 복사’를 다시 누를 수 있어요.');
      expect(result).not.toHaveTextContent('재발급');
      expect(document.body.innerHTML).not.toContain(raw);
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(mockIssue).toHaveBeenCalledTimes(1);
      expect(mockReissue).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('[IOS-017] 앱을 다시 열어도 설치된 단축어의 영문 이름으로 키 변경 없이 확인한다', async () => {
    const credential = { credentialId: issued.credentialId, status: 'active', lastUsedAt: '2026-12-17T09:00:00Z' };
    mockStatus.mockResolvedValue({ kind: 'found', credential });
    const visibility = jest.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const first = renderSettings();
    startConnectionCheck(await openNotificationGuide());
    first.unmount();
    renderSettings();
    await openNotificationGuide();
    const help = screen.getByRole('button', { name: '단축어를 찾지 못했나요?' });
    expect(help).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(help);
    expect(help).toHaveAttribute('aria-expanded', 'true');
    const english = screen.getByRole('link', { name: 'GagegomPay로 확인' });
    const href = 'shortcuts://run-shortcut?name=GagegomPay&input=text&text=' + encodeURIComponent('[가계부 연결 확인]');
    expect(english).toHaveAttribute('href', href);
    startConnectionCheck(english);
    expect(english).toBeVisible();
    expect(english).toHaveAttribute('href', href);
    expect(screen.getByRole('status')).toHaveTextContent('단축어 실행 후 가계부로 돌아오세요.');
    visibility.mockReturnValueOnce('hidden');
    fireEvent(document, new Event('visibilitychange'));
    expect(mockStatus).toHaveBeenCalledTimes(2);
    mockStatus.mockResolvedValue({ kind: 'found', credential: { ...credential, lastUsedAt: '2026-12-19T08:13:00Z' } });
    fireEvent(document, new Event('visibilitychange'));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('서버 인증을 확인했어요.'));
    expect(help).toHaveAttribute('aria-expanded', 'false');
    expect(document.body.innerHTML).not.toContain(credential.credentialId);
    expect(mockIssue).not.toHaveBeenCalled();
    expect(mockReissue).not.toHaveBeenCalled();
    expect(mockRevoke).not.toHaveBeenCalled();
  });

  it('앱 복귀 조회가 실패한 뒤 다시 성공하면 연결 오류만 지우고 실제 인증 결과를 유지한다', async () => {
    jest.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const credential = { credentialId: issued.credentialId, status: 'active' };
    const used = { ...credential, lastUsedAt: '2026-12-01T01:01:00Z' };
    mockStatus.mockResolvedValueOnce({ kind: 'found', credential })
      .mockResolvedValueOnce({ kind: 'found', credential: used })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ kind: 'found', credential: { ...used, cardNotificationStatus: 'recorded' } });
    renderSettings();
    startConnectionCheck(await openNotificationGuide());
    fireEvent(document, new Event('visibilitychange'));
    expect(await screen.findByText(/서버 인증을 확인/)).toBeVisible();
    fireEvent(document, new Event('visibilitychange'));
    expect(await screen.findByText(/연결 상태를 확인하지 못했어요/)).toBeVisible();
    fireEvent(document, new Event('visibilitychange'));
    expect(await screen.findByText(/카드 앱 알림 처리 확인/)).toBeVisible();
    expect(screen.queryByText(/연결 상태를 확인하지 못했어요/)).toBeNull();
    expect(screen.getByText(/서버 인증을 확인/)).toBeVisible();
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
      expect(decodeURIComponent(link.getAttribute('href')!)).toBe(sharedCheckUrl);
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
