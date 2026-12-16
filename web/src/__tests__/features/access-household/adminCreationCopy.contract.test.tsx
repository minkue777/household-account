import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import AdminPage from '@/app/admin/page';
import type { AdminOperationsDashboardWireView } from '@/platform/functions-api';

const mockDashboard = jest.fn();
const mockLatency = jest.fn();
const mockCreate = jest.fn();
const mockDelete = jest.fn();
const mockShareKey = jest.fn();
const mockWriteText = jest.fn();
jest.mock('@/features/access-household/application/adminHouseholds', () => ({
  adminHouseholds: { delete: (...args: unknown[]) => mockDelete(...args), dashboard: (...args: unknown[]) => mockDashboard(...args), functionLatency: () => mockLatency(), create: (...args: unknown[]) => mockCreate(...args), getLegacyShareKey: (...args: unknown[]) => mockShareKey(...args) },
}));
jest.mock('@/lib/authService', () => ({
  onAuthChange: (callback: (user: unknown) => void) => { callback({ uid: 'admin', email: 'admin@example.test' }); return () => {}; },
  logOut: jest.fn(), signInWithGoogle: jest.fn(),
}));
jest.mock('@/contexts/AppDialogContext', () => ({ useAppDialog: () => ({ showConfirm: jest.fn(), showPrompt: jest.fn() }) }));
jest.mock('@/features/access-household/application/assetOwnerProfiles', () => ({ assetOwnerProfiles: {} }));
jest.mock('@/platform/functions-api', () => ({ AdminAccessError: class extends Error {} }));
jest.mock('@/components/admin/AdminOperationsOverview', () => ({
  AdminOperationsOverview: ({ dashboard }: { dashboard: AdminOperationsDashboardWireView }) => (
    <div><span>대시보드</span><span>{dashboard.service.revision} · {dashboard.functionLatency.status}</span></div>
  ),
}));
jest.mock('@/components/admin/AdminHouseholdList', () => ({
  AdminHouseholdList: ({ copiedKey, onCopy, onDelete }: {
    copiedKey?: string;
    onCopy(id: string): void;
    onDelete(value: { householdId: string; aggregateVersion: number }): void;
  }) => <div>
    {copiedKey ? '복사 완료' : ''}
    <button onClick={() => onCopy('a')}>복사 A</button>
    <button onClick={() => onCopy('b')}>복사 B</button>
    <button onClick={() => onDelete({ householdId: 'a', aggregateVersion: 1 })}>가구 삭제</button>
  </div>,
}));

const dashboardFixture = (): AdminOperationsDashboardWireView => ({
  generatedAt: '2026-09-16T00:00:00Z',
  service: { apiStatus: 'online', health: 'healthy', serviceName: 'admin', revision: 'test', region: 'asia-northeast3' },
  summary: { activeHouseholds: 0, deletedHouseholds: 0, activeMembers: 0, todayAccessCount: 0, totalAccessCount: 0, unhealthyProviders: 0, openIncidents: 0 },
  households: [], dailyAccess: [], scheduledJobs: [], providerHealth: [], incidents: [],
  functionLatency: { status: 'available', windowHours: 24, operations: [] }, billingCost: { status: 'unavailable' },
});

describe('관리자 가구 생성 후 키 복사', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockDashboard.mockResolvedValue(dashboardFixture());
    mockLatency.mockResolvedValue(dashboardFixture().functionLatency);
    mockCreate.mockResolvedValue({ householdId: 'new-household' });
    mockShareKey.mockResolvedValue({ legacyShareKey: 'generated-share-key' });
    mockWriteText.mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: mockWriteText } });
  });

  it('한글 조합을 마치는 Enter는 무시하고 대기 중 입력한 다음 이름과 직접 복사한 키는 남긴다', async () => {
    let created!: (value: { householdId: string }) => void;
    mockCreate.mockReturnValueOnce(new Promise(resolve => { created = resolve; }));
    render(<AdminPage />);
    await screen.findByText('대시보드');
    const input = screen.getByPlaceholderText('가구 이름');
    fireEvent.change(input, { target: { value: '우리 집' } });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    expect(mockCreate).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(mockCreate).toHaveBeenCalledWith('우리 집');
    fireEvent.change(input, { target: { value: '다음 집' } });
    fireEvent.click(screen.getByText('복사 B'));
    await waitFor(() => expect(mockWriteText).toHaveBeenCalledTimes(1));
    await act(async () => created({ householdId: 'new-home' }));
    expect(input).toHaveValue('다음 집');
    expect(mockShareKey).toHaveBeenCalledTimes(1);
    expect(mockShareKey).toHaveBeenCalledWith('b');
  });

  it.each([false, true])('[ADM-001] 생성 뒤 공유 키를 자동 복사하고 복사 실패=%s도 생성 성공과 구분한다', async failure => {
    if (failure) mockWriteText.mockRejectedValueOnce(new Error('clipboard unavailable'));
    render(<AdminPage />);
    await screen.findByText('대시보드');
    fireEvent.change(screen.getByPlaceholderText('가구 이름'), { target: { value: ' 새 가구 ' } });
    fireEvent.click(screen.getByRole('button', { name: '생성' }));
    await waitFor(() => expect(mockWriteText).toHaveBeenCalledWith('generated-share-key'));
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(mockCreate).toHaveBeenCalledWith('새 가구');
    expect(mockShareKey).toHaveBeenCalledWith('new-household');
    expect(mockDashboard).toHaveBeenCalledTimes(2);
    expect(screen.getByPlaceholderText('가구 이름')).toHaveValue('');
    expect(await screen.findByText(failure ? '가구 키를 복사하지 못했습니다.' : '복사 완료')).toBeInTheDocument();
    expect(screen.queryByText('가구를 생성하지 못했습니다.')).not.toBeInTheDocument();
  });
  it('[ADM-001] 최초 통계가 늦어도 생성 후 목록을 다시 읽고 목록과 통계를 기다리지 않고 키를 복사한다', async () => {
    const original = dashboardFixture();
    const fresh = { ...original, service: { ...original.service, revision: 'created' } };
    let finishOverview!: (data: AdminOperationsDashboardWireView) => void;
    let finishLatency!: (data: AdminOperationsDashboardWireView['functionLatency']) => void;
    mockDashboard.mockResolvedValueOnce(dashboardFixture())
      .mockReturnValueOnce(new Promise(resolve => { finishOverview = resolve; }));
    mockLatency.mockReturnValueOnce(new Promise(resolve => { finishLatency = resolve; }));
    render(<AdminPage />);
    await screen.findByText('대시보드');
    fireEvent.change(screen.getByPlaceholderText('가구 이름'), { target: { value: '새 가구' } });
    fireEvent.click(screen.getByRole('button', { name: '생성' }));
    await screen.findByText('복사 완료');
    expect(mockDashboard).toHaveBeenCalledTimes(2);
    expect(mockLatency).toHaveBeenCalledTimes(1);
    expect(mockWriteText).toHaveBeenCalledWith('generated-share-key');
    await act(async () => finishOverview(fresh));
    expect(screen.getByText('created · unavailable')).toBeInTheDocument();
    await act(async () => finishLatency(fresh.functionLatency));
    expect(screen.getByText('created · available')).toBeInTheDocument();
    expect(screen.queryByText('test · available')).not.toBeInTheDocument();
  });

  it('다른 가구를 선택한 뒤 늦게 도착한 이전 공유 키는 복사하지 않는다', async () => {
    let finish!: (value: unknown) => void;
    mockShareKey.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce({ legacyShareKey: 'current' });
    render(<AdminPage />);
    fireEvent.click(await screen.findByText('복사 A'));
    fireEvent.click(screen.getByText('복사 B'));
    await screen.findByText('복사 완료');
    await act(async () => { finish({ legacyShareKey: 'stale' }); });
    expect(mockWriteText.mock.calls).toEqual([['current']]);
  });

  it('가구 삭제 확인 연타는 한 번만 전송하고 실패하면 다시 시도할 수 있다', async () => {
    let reject!: (error: Error) => void;
    mockDelete.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
    render(<AdminPage />);
    fireEvent.click(await screen.findByText('가구 삭제'));
    const confirm = await screen.findByRole('button', { name: '삭제' });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(mockDelete).toHaveBeenCalledTimes(1);
    await act(async () => { reject(new Error('stale')); });
    expect(screen.getByRole('button', { name: '삭제' })).toBeEnabled();
  });

  it('열린 장애를 빠르게 갱신하되 중복 요청을 막고 복구 후 정상 갱신 주기로 돌아간다', async () => {
    jest.useFakeTimers();
    const healthy = dashboardFixture();
    let resolve!: (value: AdminOperationsDashboardWireView) => void;
    const pending = new Promise<AdminOperationsDashboardWireView>(done => { resolve = done; });
    mockDashboard.mockResolvedValueOnce({ ...healthy, service: { ...healthy.service, health: 'critical' } })
      .mockImplementationOnce(() => pending).mockResolvedValue(healthy);
    const view = render(<AdminPage />);
    try {
      await act(async () => {});
      expect(mockDashboard).toHaveBeenCalledTimes(1);
      await act(async () => { jest.advanceTimersByTime(10_000); });
      expect(mockDashboard).toHaveBeenCalledTimes(2);
      await act(async () => { window.dispatchEvent(new Event('focus')); jest.advanceTimersByTime(10_000); });
      expect(mockDashboard).toHaveBeenCalledTimes(2);
      await act(async () => { resolve(healthy); });
      await act(async () => { jest.advanceTimersByTime(10_000); });
      expect(mockDashboard).toHaveBeenCalledTimes(2);
      await act(async () => { window.dispatchEvent(new Event('focus')); });
      expect(mockDashboard).toHaveBeenCalledTimes(3);
    } finally { view.unmount(); jest.useRealTimers(); }
  });

});
