import type { ClientStartupDiagnostics } from '@/platform/functions-api/clientStartupDiagnosticsContract';

jest.mock('@/composition/clientSessionScope', () => ({
  getClientSessionScope: jest.fn().mockReturnValue({ accessMode: 'member' }),
}));
jest.mock('@/platform/performance/clientStartupObservation', () => ({ readCapturedClientStartupObservation: jest.fn() }));
jest.mock('@/features/access-household/application/householdCommands', () => ({ householdCommands: { recordAppVisit: jest.fn(async () => ({})) } }));

describe('member access startup diagnostics forwarding', () => {
  const diagnostics: ClientStartupDiagnostics = { version: 1, initialVisibility: 'visible', visibilityTrackingStartedAtMs: 100,
    hiddenMs: 0, hiddenCount: 0, timingsMs: { bootstrapStarted: 100, firstHomeCompletePaint: 500 } };
  beforeEach(() => jest.resetModules());
  afterEach(() => { delete window.HouseholdNativeBridge; });

  function dependencies() {
    return {
      observation: require('@/platform/performance/clientStartupObservation') as typeof import('@/platform/performance/clientStartupObservation'),
      commands: require('@/features/access-household/application/householdCommands').householdCommands as typeof import('@/features/access-household/application/householdCommands').householdCommands,
      telemetry: require('@/platform/usage/memberAccessTelemetry') as typeof import('@/platform/usage/memberAccessTelemetry'),
    };
  }

  it('iPhone 전체 paint에서 동결한 진단을 문서당 같은 visit으로 한 번만 전송한다', async () => {
    const { observation, commands, telemetry } = dependencies();
    jest.mocked(observation.readCapturedClientStartupObservation).mockResolvedValue({ platform: 'ios-pwa', durationMs: 500, diagnostics });
    const first = telemetry.recordCurrentAppVisit();
    expect(telemetry.recordCurrentAppVisit()).toBe(first);
    await first;
    expect(commands.recordAppVisit).toHaveBeenCalledTimes(1);
    expect(commands.recordAppVisit).toHaveBeenCalledWith(expect.objectContaining({
      visitId: expect.stringMatching(/^app-visit-/), clientStartupDurationMs: 500, clientStartupDiagnostics: diagnostics,
    }));
  });

  it('Android 총시간과 별도 기준점의 상세 진단을 기존 방문 명령에 함께 전달한다', async () => {
    const { observation, commands, telemetry } = dependencies();
    const postMessage = jest.fn((message: string) => {
      const { operation, requestId } = JSON.parse(message);
      expect(operation).toBe('app.get-version');
      window.HouseholdNativeBridge?.onmessage?.({ data: JSON.stringify({
        contractVersion: 'android-bridge-response.v1', requestId,
        result: { kind: 'succeeded', value: { version: '2.1.9' } },
      }) });
    });
    window.HouseholdNativeBridge = { onmessage: null, postMessage };
    const { AndroidBridge } = await import('@/lib/bridges/androidBridge');
    expect(await AndroidBridge.getAppVersion()).toBe('2.1.9');
    const androidDiagnostics = { ...diagnostics, android: { webDurationMs: 500, bridgeRoundTripMs: 10 } };
    jest.mocked(observation.readCapturedClientStartupObservation).mockResolvedValue({ platform: 'android', durationMs: 700, diagnostics: androidDiagnostics });
    await telemetry.recordCurrentAppVisit();
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(commands.recordAppVisit).toHaveBeenCalledWith(expect.objectContaining({
      platform: 'android', androidAppVersion: '2.1.9',
      clientStartupDurationMs: 700, clientStartupDiagnostics: androidDiagnostics,
    }));
  });

  it('앱 버전을 확인하지 못해도 Android 접속은 기록한다', async () => {
    const { commands, telemetry } = dependencies();
    window.HouseholdNativeBridge = { onmessage: null, postMessage: () => { throw new Error('unavailable'); } };
    await telemetry.recordCurrentAppVisit();
    expect(commands.recordAppVisit).toHaveBeenCalledWith({ visitId: expect.any(String), platform: 'android' });
  });

  it('기동 시간 확인 중 가구가 바뀌면 새 가구로 이전 방문을 보내지 않는다', async () => {
    const { telemetry, commands, observation } = dependencies();
    const { getClientSessionScope } = require('@/composition/clientSessionScope');
    jest.mocked(observation.readCapturedClientStartupObservation).mockResolvedValue(undefined);
    const visit = telemetry.recordCurrentAppVisit();
    getClientSessionScope.mockReturnValue({ accessMode: 'member', householdId: 'other' });
    await visit;
    expect(commands.recordAppVisit).not.toHaveBeenCalled();
  });

  it('실패한 통계는 사용자 오류로 전파하거나 재전송하지 않는다', async () => {
    const { observation, commands, telemetry } = dependencies();
    jest.mocked(observation.readCapturedClientStartupObservation).mockResolvedValue(undefined);
    jest.mocked(commands.recordAppVisit).mockRejectedValue(new Error('offline'));
    await expect(telemetry.recordCurrentAppVisit()).resolves.toBeUndefined();
    await expect(telemetry.recordCurrentAppVisit()).resolves.toBeUndefined();
    expect(commands.recordAppVisit).toHaveBeenCalledTimes(1);
    expect(jest.mocked(commands.recordAppVisit).mock.calls[0][0]).not.toHaveProperty('clientStartupDiagnostics');
  });
});
