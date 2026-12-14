import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import ShortcutSettings from '@/components/settings/ShortcutSettings';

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
jest.mock('@/contexts/AppDialogContext', () => ({ useAppDialog: () => ({ showConfirm: async () => true }) }));
jest.mock('@/platform/firebase/firebaseEmulatorConfig', () => ({
  ...jest.requireActual('@/platform/firebase/firebaseEmulatorConfig'),
  firebaseRuntimeProjectId: 'my-family-project',
}));

async function openNotificationGuide() {
  fireEvent.click(await screen.findByText(/iOS 27/, { selector: 'summary' }));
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

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('[IOS-013] 공용 파일에 한 번 붙여 넣고, 설치본을 바꿔도 재발급 없이 같은 키를 복사한다', async () => {
    mockStatus.mockResolvedValue({ kind: 'notFound' });
    mockIssue.mockResolvedValue(issued);
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const open = jest.spyOn(window, 'open').mockImplementation(() => null);
    try {
      render(<ShortcutSettings />);
      expect(screen.getByRole('radio', { name: '공용 단축어' })).toBeChecked();
      fireEvent.click(await screen.findByRole('button', { name: '키 발급 및 설치' }));
      await screen.findByText(/연결 정보를 복사했어요/);
      expect(writeText).toHaveBeenCalledWith(connection);
      expect(open).toHaveBeenCalledWith(sharedUrl, '_blank', 'noopener,noreferrer');
      expect(screen.getByRole('link', { name: '설치 화면 열기' })).toHaveAttribute('href', sharedUrl);
      expect(screen.getByText(/지금만 볼 수 있어요. 공유하지 마세요/)).toBeVisible();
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
      fireEvent.click(screen.getByRole('radio', { name: '기존 단축어' }));
      expect(screen.queryByText(/모든 발신자/)).not.toBeInTheDocument();
      expect(screen.getByText(/결제 필터에 맞는 앱 알림/)).toBeVisible();
      fireEvent.click(screen.getByRole('button', { name: '키 복사' }));
      await screen.findByRole('button', { name: '복사됨' });
      expect(writeText).toHaveBeenLastCalledWith(`Bearer ${raw}`);
      expect(screen.getByRole('link', { name: '설치 화면 열기' })).toHaveAttribute('href', issued.installUrl);
      fireEvent.click(screen.getByRole('radio', { name: '공용 단축어' }));
      fireEvent.click(screen.getByRole('button', { name: '연결 정보 복사' }));
      await screen.findByText(/연결 정보를 복사했어요/);
      expect(writeText).toHaveBeenLastCalledWith(connection);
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
      render(<ShortcutSettings />);
      expect(screen.getByRole('radio', { name: '공용 단축어' })).toBeChecked();
      fireEvent.click(await screen.findByRole('button', { name: '재발급' }));
      await waitFor(() => expect(open).toHaveBeenCalledWith(sharedUrl, '_blank', 'noopener,noreferrer'));
      expect(mockReissue).toHaveBeenCalledWith('existing', 2);
      expect(writeText).toHaveBeenCalledWith(connection);
      expect(screen.getByRole('link', { name: '설치 화면 열기' })).toHaveAttribute('href', sharedUrl);
      expect(document.body.innerHTML).not.toContain(raw);
      fireEvent.click(screen.getByRole('radio', { name: '기존 단축어' }));
      expect(screen.queryByRole('link', { name: '설치 화면 열기' })).not.toBeInTheDocument();
      expect(open).toHaveBeenCalledTimes(1);
    } finally {
      open.mockRestore();
    }
  });

  it('[IOS-013] 공용 복사 거절 시 직접 볼 수 있고 인증 확인 후에는 원문을 지운다', async () => {
    mockStatus.mockResolvedValueOnce({ kind: 'notFound' }).mockResolvedValue({
      kind: 'found', credential: { credentialId: issued.credentialId, status: 'active', lastUsedAt: '2026-12-13T01:01:00Z' },
    });
    mockIssue.mockResolvedValue(issued);
    const writeText = jest.fn().mockRejectedValue(new Error('Clipboard denied'));
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const open = jest.spyOn(window, 'open').mockImplementation(() => null);
    try {
      render(<ShortcutSettings />);
      expect(screen.getByRole('radio', { name: '공용 단축어' })).toBeChecked();
      fireEvent.click(await screen.findByRole('button', { name: '키 발급 및 설치' }));
      const reveal = await screen.findByRole('button', { name: '직접 보기' });
      expect(open).not.toHaveBeenCalled();
      expect(document.body.innerHTML).not.toContain(raw);
      expect(screen.getByRole('link', { name: '설치 화면 열기' })).toHaveAttribute('href', sharedUrl);
      fireEvent.click(reveal);
      expect(screen.getByText(connection)).toBeVisible();
      startConnectionCheck(await openNotificationGuide());
      fireEvent(document, new Event('visibilitychange'));
      await screen.findByText('서버 인증을 확인했어요.');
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
      render(<ShortcutSettings />);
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

    render(<ShortcutSettings />);

    const header = screen.getByTestId('shortcut-settings-header');
    expect(await within(header).findByRole('button', { name: '재발급' })).toBeInTheDocument();
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(screen.queryByText('폐기')).not.toBeInTheDocument();
    expect(screen.queryByText(/최근 사용/)).not.toBeInTheDocument();
    expect(screen.queryByText(/발급되어 있습니다/)).not.toBeInTheDocument();
  });

  it('발급된 키가 없으면 최초 발급 및 설치 버튼을 표시한다', async () => {
    mockStatus.mockResolvedValue({ kind: 'notFound' });

    render(<ShortcutSettings />);

    expect(
      await screen.findByRole('button', { name: '키 발급 및 설치' })
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '재발급' })).not.toBeInTheDocument();
    expect(screen.queryByText(/설치 질문|서버와 개인 키|연결 확인 대기/)).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /연결 확인/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: '기존 단축어' }));
    expect(screen.queryByText(/붙여 넣어|기존 키로/)).not.toBeInTheDocument();
  });

  it('[IOS-016][IOS-017] 기존 키로 연결을 확인하고 다른 키의 사용 기록은 인증 성공으로 표시하지 않는다', async () => {
    const credential = { credentialId: 'existing', status: 'active', lastUsedAt: '2026-12-01T01:00:00Z' };
    mockStatus.mockResolvedValueOnce({ kind: 'found', credential }).mockResolvedValue({
      kind: 'found', credential: { ...credential, credentialId: 'replacement', lastUsedAt: '2026-12-02T01:00:00Z' },
    });
    render(<ShortcutSettings />);
    fireEvent.click(screen.getByRole('radio', { name: '기존 단축어' }));
    const link = await openNotificationGuide();
    expect(decodeURIComponent(link.getAttribute('href')!)).toBe(
      'shortcuts://run-shortcut?name=가계부 문자등록&input=text&text=[가계부 연결 확인]'
    );
    startConnectionCheck(link);
    expect(mockStatus).toHaveBeenCalledTimes(1);
    fireEvent(document, new Event('visibilitychange'));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/새 인증 요청이 없/));
    expect(mockIssue).not.toHaveBeenCalled();
    expect(mockReissue).not.toHaveBeenCalled();
    expect(mockRevoke).not.toHaveBeenCalled();
  });

  it('[IOS-016][IOS-017] 키를 노출하지 않고 연결·필터·설명을 제공하며 복귀 후 서버 인증과 카드 알림 처리를 구분한다', async () => {
    const credential = { credentialId: 'new-key-id', credentialVersion: 1, issuedAt: '2026-12-01T01:00:00Z' };
    const used = { ...credential, status: 'active', masked: true, lastUsedAt: '2026-12-01T01:01:00Z' };
    mockStatus.mockResolvedValueOnce({ kind: 'notFound' })
      .mockResolvedValueOnce({ kind: 'found', credential: used })
      .mockResolvedValue({ kind: 'found', credential: { ...used, cardNotificationStatus: 'recorded' } });
    mockIssue.mockResolvedValue({
      ...credential, kind: 'issued', rawCredential: 'private-key', installUrl: 'https://www.icloud.com/shortcuts/test-install',
    });
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const open = jest.spyOn(window, 'open').mockImplementation(() => null);
    const visibility = jest.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    try {
      render(<ShortcutSettings />);
      fireEvent.click(screen.getByRole('radio', { name: '기존 단축어' }));
      fireEvent.click(await screen.findByRole('button', { name: '키 발급 및 설치' }));
      const link = await openNotificationGuide();
      fireEvent.click(screen.getByRole('button', { name: '직접 보기' }));
      expect(screen.getByText('Bearer private-key')).toBeInTheDocument();
      expect(decodeURIComponent(link.getAttribute('href')!)).toBe(
        'shortcuts://run-shortcut?name=가계부 문자등록&input=text&text=[가계부 연결 확인]'
      );
      expect(writeText).toHaveBeenCalledWith('Bearer private-key');
      writeText.mockClear();
      fireEvent.click(screen.getByRole('button', { name: /설명 복사/ }));
      fireEvent.click(screen.getByText(/직접 만들기/, { selector: 'summary' }));
      fireEvent.click(screen.getByRole('button', { name: /필터 복사/ }));
      await waitFor(() => expect(screen.getAllByRole('button', { name: /복사했어요/ })).toHaveLength(2));
      expect(writeText).toHaveBeenCalledTimes(2);
      const [[description], [filter]] = writeText.mock.calls;
      expect(filter).toContain('카드알림');
      expect(filter).toContain('승인|취소');
      expect(filter).toContain('OTP');
      // 단축어의 ICU 시작 플래그를 JS 플래그로 바꿔 실제 복사한 식을 검사한다.
      const payments = new RegExp(filter.replace(/^\(\?is\)/, ''), 'is');
      const futureCard = '[카드알림]\n새카드\n가맹점에서 6,500원 사용';
      expect(futureCard.match(payments)?.[0]).toBe(futureCard);
      for (const excluded of ['OTP', '인증 번호', '로그인', '거절', '광고', '결제 예정']) {
        expect(payments.test(futureCard + '\n' + excluded)).toBe(false);
      }
      expect(description).toContain(filter);
      expect(description).toContain('가계부 문자등록');
      expect([description, filter].join('\n')).not.toMatch(/private-key|new-key-id|Bearer|https?:\/\//i);

      startConnectionCheck(link);
      visibility.mockReturnValueOnce('hidden');
      fireEvent(document, new Event('visibilitychange'));
      expect(mockStatus).toHaveBeenCalledTimes(1);
      fireEvent(document, new Event('visibilitychange'));
      await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/서버 인증을 확인/));
      const header = screen.getByTestId('shortcut-settings-header');
      expect(header).toHaveTextContent(/카드 앱 알림 대기/);
      expect(screen.queryByText('Bearer private-key')).not.toBeInTheDocument();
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
    render(<ShortcutSettings />);
    const header = screen.getByTestId('shortcut-settings-header');
    await within(header).findByRole('button', { name: '재발급' });
    expect(header).toHaveTextContent(message);
    expect(header).not.toHaveTextContent(/알림 대기|처리 확인/);
  });

  it('[T-IOS-INSTALL-001][IOS-013] 실제 설치 화면은 Authorization 값을 복사하고 원문 없는 서버 설치 URL을 연다', async () => {
    mockStatus.mockResolvedValue({ kind: 'notFound' });
    const result = {
      kind: 'issued', credentialId: 'credential-new', credentialVersion: 1,
      rawCredential: 'one-time-secret', installUrl: 'https://www.icloud.com/shortcuts/test-install',
      issuedAt: '2026-10-05T09:00:00+09:00',
    };
    mockIssue.mockResolvedValue(result);
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const open = jest.spyOn(window, 'open').mockImplementation(() => null);
    try {
      const view = render(<ShortcutSettings />);
      fireEvent.click(screen.getByRole('radio', { name: '기존 단축어' }));
      fireEvent.click(await screen.findByRole('button', { name: '키 발급 및 설치' }));
      fireEvent.click(await screen.findByRole('button', { name: '직접 보기' }));
      expect(await screen.findByText('Bearer one-time-secret')).toBeInTheDocument();
      expect(writeText).toHaveBeenCalledWith('Bearer one-time-secret');
      await waitFor(() => expect(open).toHaveBeenCalledWith(result.installUrl, '_blank', 'noopener,noreferrer'));
      expect(screen.getByRole('link', { name: '설치 화면 열기' })).toHaveAttribute('href', result.installUrl);

      view.unmount();
      mockStatus.mockResolvedValue({ kind: 'found', credential: { credentialId: result.credentialId, credentialVersion: 1, status: 'active' } });
      render(<ShortcutSettings />);
      await screen.findByRole('button', { name: '재발급' });
      expect(screen.queryByText('Bearer one-time-secret')).not.toBeInTheDocument();
      expect(mockRevoke).not.toHaveBeenCalled();
    } finally {
      open.mockRestore();
    }
  });

  it.each([false, true])('[IOS-013] Safari의 복사 요청은 탭 직후 시작하고 키가 발급되어야 설치 화면을 연다 (공용 %s)', async shared => {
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
      render(<ShortcutSettings />);
      if (!shared) fireEvent.click(screen.getByRole('radio', { name: '기존 단축어' }));
      fireEvent.click(await screen.findByRole('button', { name: '키 발급 및 설치' }));
      expect(write).toHaveBeenCalledTimes(1);
      expect(open).not.toHaveBeenCalled();
      const installUrl = 'https://www.icloud.com/shortcuts/demo';
      await act(async () => {
        issue({ kind: 'issued', credentialId: 'abc', credentialVersion: 1, rawCredential: shared ? raw : 'private', installUrl });
      });
      const item = write.mock.calls[0][0][0];
      const blob = await item.content['text/plain'];
      const reader = new FileReader();
      const content = new Promise(resolve => { reader.onload = () => resolve(reader.result); });
      reader.readAsText(blob);
      expect(await content).toBe(shared ? connection : 'Bearer private');
      await waitFor(() => expect(open).toHaveBeenCalledWith(shared ? sharedUrl : installUrl, '_blank', 'noopener,noreferrer'));
    } finally {
      open.mockRestore();
      if (saved) Object.defineProperty(window, 'ClipboardItem', saved);
      else Reflect.deleteProperty(window, 'ClipboardItem');
    }
  });

  it('[T-IOS-INSTALL-001][IOS-013] 복사 권한 거절은 발급을 되돌리지 않고 명시적 복사와 설치 링크를 보존한다', async () => {
    mockStatus.mockResolvedValue({ kind: 'notFound' });
    mockIssue.mockResolvedValue({
      kind: 'issued', credentialId: 'credential-new', credentialVersion: 1,
      rawCredential: 'recoverable-secret', installUrl: 'https://www.icloud.com/shortcuts/test-install',
      issuedAt: '2026-10-05T09:00:00+09:00',
    });
    const writeText = jest.fn().mockRejectedValueOnce(new Error('Clipboard denied')).mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const open = jest.spyOn(window, 'open').mockImplementation(() => null);
    try {
      render(<ShortcutSettings />);
      fireEvent.click(screen.getByRole('radio', { name: '기존 단축어' }));
      fireEvent.click(await screen.findByRole('button', { name: '키 발급 및 설치' }));
      fireEvent.click(await screen.findByRole('button', { name: '키 복사' }));
      await screen.findByRole('button', { name: '복사됨' });
      expect(writeText).toHaveBeenLastCalledWith('Bearer recoverable-secret');
      expect(screen.getByRole('link', { name: '설치 화면 열기' })).toHaveAttribute('href', 'https://www.icloud.com/shortcuts/test-install');
      expect(open).not.toHaveBeenCalled();
      expect(mockIssue).toHaveBeenCalledTimes(1);
      expect(mockRevoke).not.toHaveBeenCalled();
    } finally {
      open.mockRestore();
    }
  });

  it('[T-IOS-SEC-002][IOS-013] 다른 요청에서 이미 발급했으면 상태만 재조회하고 키나 설치 화면을 다시 노출하지 않는다', async () => {
    mockStatus.mockResolvedValueOnce({ kind: 'notFound' }).mockResolvedValue({
      kind: 'found', credential: { credentialId: 'existing', credentialVersion: 2, status: 'active' },
    });
    mockIssue.mockResolvedValue({ kind: 'alreadyIssued', credentialId: 'existing', credentialVersion: 2 });
    render(<ShortcutSettings />);
    fireEvent.click(await screen.findByRole('button', { name: '키 발급 및 설치' }));
    await screen.findByText('이미 발급된 키는 다시 볼 수 없습니다. 필요하면 재발급해 주세요.');
    expect(screen.queryByRole('link', { name: '설치 화면 열기' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '재발급' })).toBeInTheDocument();
    expect(mockStatus).toHaveBeenCalledTimes(2);
  });
});
