import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useAndroidUpdateScreen } from '@/components/AndroidUpdateScreen';

jest.mock('@/components/AppLoadingScreen', () => () => <div>버전 확인 중</div>);

function App() {
  return useAndroidUpdateScreen() ?? <main>가계부 본문</main>;
}

function installBridge(version: string | null) {
  const postMessage = jest.fn((message: string) => {
    const { requestId } = JSON.parse(message);
    window.HouseholdNativeBridge?.onmessage?.({ data: JSON.stringify({
      contractVersion: 'android-bridge-response.v1', requestId,
      result: { kind: 'succeeded', value: { version } },
    }) });
  });
  window.HouseholdNativeBridge = { onmessage: null, postMessage };
  return postMessage;
}

describe('Android 웹 최소 지원 버전', () => {
  const previous = process.env.NEXT_PUBLIC_ANDROID_UPDATE_REPOSITORY;
  beforeEach(() => {
    process.env.NEXT_PUBLIC_ANDROID_UPDATE_REPOSITORY = 'example/household-account';
  });
  afterEach(() => {
    cleanup();
    delete window.HouseholdNativeBridge;
    if (previous === undefined) delete process.env.NEXT_PUBLIC_ANDROID_UPDATE_REPOSITORY;
    else process.env.NEXT_PUBLIC_ANDROID_UPDATE_REPOSITORY = previous;
    jest.useRealTimers();
  });

  it.each(['1.99.99', '2.0.12', '2.0.41', '2.0.999'])('%s는 화면에 다시 돌아와도 진입하지 못한다', async version => {
    const request = installBridge(version);
    const view = render(<App />);
    expect(screen.queryByText('가계부 본문')).toBeNull();
    const link = await screen.findByRole('link', { name: '2.1.0 다운로드' });
    expect(link).toHaveAttribute('href', 'https://github.com/example/household-account/releases/download/v2.1.0/household-account-v2.1.0.apk');
    expect(screen.getByText(version)).toBeVisible();
    expect(screen.queryByRole('button')).toBeNull();
    fireEvent.focus(window);
    view.rerender(<App />);
    expect(screen.queryByText('가계부 본문')).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each(['2.1.0', '2.1.1', '2.10.0', '3.0.0'])('%s는 바로 이용한다', async version => {
    installBridge(version);
    render(<App />);
    expect(await screen.findByText('가계부 본문')).toBeVisible();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it.each([null, '', '잘못된 버전', '2.1', '2.1.0-beta'])('확인할 수 없는 값 %s에는 재확인을 제공한다', async version => {
    installBridge(version);
    render(<App />);
    expect(await screen.findByRole('button', { name: '다시 확인' })).toBeVisible();
    expect(screen.getByRole('link', { name: '2.1.0 다운로드' })).toBeVisible();
    expect(screen.queryByText('가계부 본문')).toBeNull();
  });

  it('버전 확인이 한 번 실패해도 최신 버전으로 확인되면 진입한다', async () => {
    installBridge('2.1.0').mockImplementationOnce(() => { throw new Error('bridge unavailable'); });
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: '다시 확인' }));
    expect(await screen.findByText('가계부 본문')).toBeVisible();
  });

  it('응답 지연도 진입을 허용하지 않고, 재확인에서 구버전을 판정한다', async () => {
    jest.useFakeTimers();
    const request = installBridge('2.0.12');
    request.mockImplementationOnce(() => {});
    render(<App />);
    expect(screen.getByText('버전 확인 중')).toBeVisible();
    await act(async () => { jest.advanceTimersByTime(5000); });
    expect(screen.queryByText('가계부 본문')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '다시 확인' }));
    expect(await screen.findByText('2.0.12')).toBeVisible();
    expect(screen.queryByText('가계부 본문')).toBeNull();
  });

  it('일반 웹과 iPhone처럼 Android 브리지가 없으면 통과한다', () => {
    render(<App />);
    expect(screen.getByText('가계부 본문')).toBeVisible();
  });

  it('개인 설치에서 업데이트 저장소가 없으면 원본 APK를 안내하지 않는다', () => {
    delete process.env.NEXT_PUBLIC_ANDROID_UPDATE_REPOSITORY;
    const request = installBridge('2.0.12');
    render(<App />);
    expect(screen.getByText('가계부 본문')).toBeVisible();
    expect(request).not.toHaveBeenCalled();
  });
});
