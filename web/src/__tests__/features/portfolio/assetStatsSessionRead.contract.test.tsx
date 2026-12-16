import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Profiler } from 'react';
import AssetStatsPage from '@/app/assets/stats/page';
import { peekAssetStatisticsHistory, readAssetStatisticsHistory } from '@/platform/reporting/assetStatisticsReadModel';
import { subscribeToAssets, getAllStockHoldings } from '@/lib/assetService';
import { getDividendSnapshot, getDividendEventsByYear, type DividendSnapshotData } from '@/platform/reporting/dividendRecords';
import type { Asset, AssetHistoryEntry } from '@/types/asset';
import { getTodayLocalDate } from '@/lib/utils/date';
import { invalidateAssetStatisticsCache } from '@/platform/reporting/assetStatisticsQueryCache';
import { ANDROID_NATIVE_RESUME_EVENT } from '@/platform/android-host/androidLifecycleEvents';

let mockScope = { householdKey: 'house-1', isSessionVerified: false, remoteReadEpoch: 0, currentMember: { id: 'member-1' } };
jest.mock('@/composition/clientSessionScope', () => ({
  getClientSessionScope: () => ({ principalUid: 'uid', householdId: mockScope.householdKey,
    memberId: mockScope.currentMember.id, sessionGeneration: 1 }),
}));
jest.mock('@/contexts/HouseholdContext', () => ({ useHousehold: () => mockScope }));
jest.mock('@/lib/assetService', () => ({
  subscribeToAssets: jest.fn(() => () => {}),
  getAllStockHoldings: jest.fn(async () => []),
}));
jest.mock('@/platform/reporting/dividendRecords', () => ({
  getDividendSnapshot: jest.fn(async () => null),
  getDividendEventsByYear: jest.fn(async () => []),
}));
jest.mock('@/platform/reporting/assetStatisticsReadModel', () => ({ readAssetStatisticsHistory: jest.fn(), peekAssetStatisticsHistory: jest.fn() }));
const mockTrendOptions = jest.fn();
const mockBarInputs = jest.fn();
jest.mock('react-chartjs-2', () => {
  const React = jest.requireActual<typeof import('react')>('react');
  return {
    Line: React.forwardRef(function MockLine({ data, options }: { data: unknown; options: unknown }, _ref) {
      mockTrendOptions(options, data);
      return <output data-testid="chart">{JSON.stringify(data)}</output>;
    }),
    Bar: ({ data }: { data: unknown }) => {
      mockBarInputs(data);
      return <output data-testid="bar-chart">{JSON.stringify(data)}</output>;
    },
  };
});
const read = jest.mocked(readAssetStatisticsHistory);
function entry(assetId: string, date: string, balance: number, extra = {}): AssetHistoryEntry { return { id: assetId + date, householdId: 'house-1', assetId, date, balance, changeAmount: 0, createdAt: new Date(), ...extra }; }
function deferred<T>() { let resolve!: (value: T) => void; let reject!: (reason: unknown) => void; const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; }); return { promise, resolve, reject }; }
function dividendSnapshot(amount: number): DividendSnapshotData { return { monthlyData: [amount, ...Array(11).fill(0)], events: {} }; }
describe('actual asset statistics page', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockScope = { householdKey: 'house-1', isSessionVerified: false, remoteReadEpoch: 0, currentMember: { id: 'member-1' } };
    read.mockResolvedValue([]);
    jest.mocked(peekAssetStatisticsHistory).mockReset().mockReturnValue(undefined);
    jest.mocked(getAllStockHoldings).mockReset().mockResolvedValue([]);
    jest.mocked(getDividendSnapshot).mockReset().mockResolvedValue(null);
    jest.mocked(getDividendEventsByYear).mockReset().mockResolvedValue([]);
  });
  it('자산 추이에서 백만 원씩 차이 나는 눈금도 억원 단위로 구분한다', async () => {
    mockScope.isSessionVerified = true;
    read.mockResolvedValueOnce([entry('TOTAL', getTodayLocalDate(), 432_000_000)]);
    render(<AssetStatsPage />);
    await screen.findByText('432,000,000');
    const label = mockTrendOptions.mock.calls.at(-1)![0].scales.y.ticks.callback;
    expect([430_000_000, 431_000_000, 432_000_000].map(value => label(value))).toEqual(['4.3억', '4.31억', '4.32억']);
    expect([-12_345_000, 0, 9_500, 10_000].map(value => label(value))).toEqual(['-1,234.5만', '0', '9,500원', '1만']);
  });
  it('waits for restored session, reads again on household change and discards old replies', async () => {
    let oldResolve!: (rows: AssetHistoryEntry[]) => void;
    read.mockImplementationOnce(() => new Promise(resolve => { oldResolve = resolve; }));
    const { rerender } = render(<AssetStatsPage />);
    expect(read).not.toHaveBeenCalled();
    expect(getAllStockHoldings).not.toHaveBeenCalled();
    expect(getDividendSnapshot).not.toHaveBeenCalled();
    expect(getDividendEventsByYear).not.toHaveBeenCalled();
    mockScope.isSessionVerified = true; rerender(<AssetStatsPage />);
    await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    mockScope = { ...mockScope, householdKey: 'house-2' }; rerender(<AssetStatsPage />);
    await screen.findByText('데이터가 없습니다');
    await act(async () => oldResolve([entry('TOTAL', '2026-08-01', 123456)]));
    expect(screen.queryByText('123,456')).not.toBeInTheDocument();
  });
  it.each(['household', 'member', 'remote epoch'] as const)('hides a completed source in the first %s-change commit before passive effects clear it', async change => {
    mockScope.isSessionVerified = true;
    read.mockResolvedValueOnce([entry('TOTAL', getTodayLocalDate(), 987654)]);
    const commits: string[] = [];
    const page = () => (
      <Profiler id="asset-stats" onRender={() => { commits.push(document.body.textContent ?? ''); }}>
        <AssetStatsPage />
      </Profiler>
    );
    const { rerender } = render(page());
    await screen.findByText('987,654');
    expect(mockTrendOptions.mock.calls.at(-1)![0].animation).toEqual({ duration: 150 });
    commits.length = 0;
    read.mockImplementationOnce(() => new Promise<AssetHistoryEntry[]>(() => {}));
    mockScope = change === 'household'
      ? { ...mockScope, householdKey: 'house-2' }
      : change === 'member' ? { ...mockScope, currentMember: { id: 'member-2' } }
      : { ...mockScope, remoteReadEpoch: mockScope.remoteReadEpoch + 1 };
    rerender(page());
    expect(commits.length).toBeGreaterThan(0);
    expect(commits[0]).toContain('불러오는 중...');
    for (const committedText of commits) {
      expect(committedText).not.toContain('987,654');
      expect(committedText).not.toContain('987654');
      expect(committedText).not.toContain('자산 변동 차트');
      expect(committedText).not.toContain('배당금 현황');
    }
    expect(read).toHaveBeenCalledTimes(2);
  });
  it('does not expose an earlier household failure in the first commit of a new pending source', async () => {
    mockScope.isSessionVerified = true;
    read.mockRejectedValueOnce(new Error('previous household unavailable'));
    const commits: string[] = [];
    const page = () => (
      <Profiler id="asset-stats-error" onRender={() => { commits.push(document.body.textContent ?? ''); }}>
        <AssetStatsPage />
      </Profiler>
    );
    const { rerender } = render(page());
    await screen.findByRole('alert');
    commits.length = 0;
    read.mockImplementationOnce(() => new Promise<AssetHistoryEntry[]>(() => {}));
    mockScope = { ...mockScope, householdKey: 'house-2' };
    rerender(page());
    expect(commits[0]).toContain('불러오는 중...');
    expect(commits.every(text => !text.includes('자산 통계를 불러오지 못했습니다.'))).toBe(true);
    expect(screen.queryByRole('button', { name: '다시 시도' })).not.toBeInTheDocument();
  });
  it('[T-STAT-AST-003][STAT-AST-001] shows only asset-type series, preserves observed zero and reads ALL without a 2020 cutoff', async () => {
    mockScope.isSessionVerified = true;
    read.mockResolvedValue([
      entry('TOTAL', '2019-01-01', 0), entry('TYPE_stock', '2019-01-01', 50),
      entry('TYPE_loan', '2019-01-01', -50), entry('TYPE_savings', '2019-01-01', 0),
      entry('OWNER_REF_profile:old', '2019-01-01', 0, { ownerKey: 'profile:old', ownerDisplayName: '다온' }),
    ]);
    render(<AssetStatsPage />);
    await screen.findByText('마지막 기록 자산');
    expect(read).toHaveBeenCalledWith(expect.any(String), { cacheEpoch: 0 });
    expect(screen.queryByText('데이터가 없습니다')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '다온' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('소유자별 자산 추이')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '예적금' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '대출' })).toBeEnabled();
    expect(JSON.parse(screen.getByTestId('chart').textContent!).datasets[0].data).toEqual([0]);
    fireEvent.click(screen.getByRole('button', { name: '주식' }));
    expect(screen.getByRole('button', { name: '전체 자산' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: '주식' })).toHaveAttribute('aria-pressed', 'true');
    expect(JSON.parse(screen.getByTestId('chart').textContent!).datasets.map((dataset: { label: string }) => dataset.label)).toEqual(['전체', '주식']);
    fireEvent.click(screen.getByRole('button', { name: '전체 기간' }));
    expect(screen.getByTestId('chart').textContent).toContain('1/1');
    fireEvent.click(screen.getByRole('button', { name: '6개월' }));
    expect(screen.getByRole('button', { name: '주식' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByRole('button', { name: '다온' })).not.toBeInTheDocument();
    expect(screen.getByTestId('chart').textContent).not.toContain('다온');
    expect(read).toHaveBeenCalledTimes(1);
  });
  it('[STAT-AST-003] 선택 기간에 전부 0원인 유형은 빼고 선택이 사라지면 전체 자산으로 돌아간다', async () => {
    mockScope.isSessionVerified = true;
    read.mockResolvedValue([
      entry('TOTAL', '2019-01-01', 80), entry('TYPE_stock', '2019-01-01', 80),
      entry('TOTAL', '2019-02-01', 0), entry('TYPE_stock', '2019-02-01', 0),
    ]);
    render(<AssetStatsPage />);
    const total = await screen.findByRole('button', { name: '전체 자산' });
    const chart = screen.getByTestId('chart');
    expect(total).toBeDisabled();
    expect(screen.queryByRole('button', { name: '주식' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '전체 기간' }));
    expect(total).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: '주식' }));
    fireEvent.click(total);
    expect(JSON.parse(chart.textContent!).datasets).toMatchObject([{ label: '주식', data: [80, 0] }]);
    fireEvent.click(screen.getByRole('button', { name: '3개월' }));
    expect(screen.queryByRole('button', { name: '주식' })).not.toBeInTheDocument();
    expect(total).toHaveAttribute('aria-pressed', 'true');
    expect(total).toBeDisabled();
    expect(screen.getByTestId('chart')).toBe(chart);
    expect(JSON.parse(chart.textContent!).datasets).toMatchObject([{ label: '전체', data: [0] }]);
    fireEvent.click(screen.getByRole('button', { name: '전체 기간' }));
    expect(screen.getByRole('button', { name: '주식' })).toHaveAttribute('aria-pressed', 'false');
    expect(read).toHaveBeenCalledTimes(1);
  });
  it('switches periods locally without loading, repeated child reads, or lost chart selections', async () => {
    mockScope.isSessionVerified = true;
    const today = getTodayLocalDate();
    read.mockResolvedValue([
      entry('TOTAL', '2019-01-01', 80),
      entry('TOTAL', today, 100, { changeAmount: 20 }),
    ]);
    render(<AssetStatsPage />);
    await screen.findByText('마지막 기록 자산');
    await waitFor(() => expect(getDividendSnapshot).toHaveBeenCalledTimes(1));
    expect(JSON.parse(screen.getByTestId('chart').textContent!).datasets[0].data).toEqual([80, 100]);

    fireEvent.click(screen.getByRole('button', { name: '월별' }));
    fireEvent.click(screen.getByRole('button', { name: '월별 자산 변동' }));
    const profitToggle = screen.getByRole('button', { name: '월별 자산 변동' });
    expect(profitToggle).toHaveAttribute('aria-expanded', 'true');
    const dividendCard = screen.getByText('배당금 현황').closest('.rounded-2xl') as HTMLElement;
    fireEvent.click(within(dividendCard).getAllByRole('button')[0]);
    await waitFor(() => expect(getDividendSnapshot).toHaveBeenCalledTimes(2));
    const selectedDividendYear = jest.mocked(getDividendSnapshot).mock.calls.at(-1)![0];
    const readsBefore = [read, subscribeToAssets, getAllStockHoldings, getDividendSnapshot, getDividendEventsByYear]
      .map(source => jest.mocked(source).mock.calls.length);

    // A confirmed current total also remains visible during all local changes.
    act(() => jest.mocked(subscribeToAssets).mock.calls.at(-1)![2]!([], { fromCache: false }));
    for (const period of ['전체 기간', '6개월', '1년', '3개월']) {
      fireEvent.click(screen.getByRole('button', { name: period }));
      expect(screen.queryByText('불러오는 중...')).not.toBeInTheDocument();
      expect(screen.getByText('현재 총 자산')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '월별 자산 변동' })).toBe(profitToggle);
      expect(profitToggle).toHaveAttribute('aria-expanded', 'true');
      expect(within(dividendCard).getByText(`${selectedDividendYear}년`)).toBeInTheDocument();
      expect([read, subscribeToAssets, getAllStockHoldings, getDividendSnapshot, getDividendEventsByYear]
        .map(source => jest.mocked(source).mock.calls.length)).toEqual(readsBefore);
    }
    fireEvent.click(screen.getByRole('button', { name: '전체 기간' }));
    expect(screen.getByTestId('chart').textContent).toContain('1/1');
    expect(read).toHaveBeenCalledTimes(1);
  });
  it('refreshes the complete source for an explicit remote-read revision', async () => {
    mockScope.isSessionVerified = true;
    read.mockResolvedValueOnce([entry('TOTAL', '2019-01-01', 10)]);
    const { rerender } = render(<AssetStatsPage />);
    await screen.findByText('10');
    read.mockResolvedValueOnce([entry('TOTAL', getTodayLocalDate(), 25)]);
    mockScope = { ...mockScope, remoteReadEpoch: 1 };
    rerender(<AssetStatsPage />);
    await screen.findByText('25');
    expect(read).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenLastCalledWith(expect.any(String), { cacheEpoch: 1 });
  });
  it('[STAT-AST-002] shares sparse series baselines and retains confirmed zero when excluding property and loans', async () => {
    mockScope.isSessionVerified = true;
    const today = getTodayLocalDate();
    read.mockResolvedValue([
      entry('TOTAL', '2019-01-01', 80), entry('FINANCIAL', '2019-01-01', 50),
      entry('TYPE_stock', '2019-01-01', 50), entry('TYPE_property', '2019-01-01', 40),
      entry('TYPE_loan', '2019-01-01', -10),
      entry('TOTAL', today, 100), entry('FINANCIAL', today, 70),
    ]);
    render(<AssetStatsPage />);
    await screen.findByText('마지막 기록 자산');
    fireEvent.click(screen.getByRole('button', { name: '주식' }));
    fireEvent.click(screen.getByRole('button', { name: '부동산' }));
    fireEvent.click(screen.getByRole('button', { name: '대출' }));
    const values = () => JSON.parse(screen.getByTestId('chart').textContent!).datasets
      .map((dataset: { label: string; data: number[] }) => [dataset.label, dataset.data]);
    expect(values()).toEqual([['전체', [80, 100]], ['주식', [50, 50]], ['부동산', [40, 40]], ['대출', [-10, -10]]]);

    // A confirmed empty balance is a real zero, not a missing observation.
    act(() => jest.mocked(subscribeToAssets).mock.calls.at(-1)![2]!([], { fromCache: false }));
    expect(values()).toEqual([['전체', [80, 0]], ['주식', [50, 0]], ['부동산', [40, 0]], ['대출', [-10, 0]]]);
    fireEvent.click(screen.getByRole('button', { name: '전체자산' }));
    expect(values()).toEqual([['금융자산', [50, 0]], ['주식', [50, 0]]]);
    expect(screen.queryByRole('button', { name: '부동산' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '대출' })).not.toBeInTheDocument();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('[STAT-AST-002] carries only observed balances across gaps on the combined chart axis', async () => {
    mockScope.isSessionVerified = true;
    read.mockResolvedValue([
      entry('TOTAL', '2020-01-01', 100), entry('TYPE_stock', '2020-01-02', 0),
      entry('TOTAL', '2020-01-03', 150), entry('TYPE_stock', '2020-01-04', 50),
    ]);
    render(<AssetStatsPage />);
    fireEvent.click(await screen.findByRole('button', { name: '전체 기간' }));
    fireEvent.click(screen.getByRole('button', { name: '주식' }));
    const { datasets } = JSON.parse(screen.getByTestId('chart').textContent!);
    expect(datasets[0].data).toEqual([100, 100, 150, 150]);
    expect(datasets[1].data).toEqual([null, 0, 0, 50]);
  });

  it('[STAT-AST-002] keeps profit navigation independent from the trend period after composing the current balance', async () => {
    mockScope.isSessionVerified = true;
    const today = getTodayLocalDate();
    const previousYear = Number(today.slice(0, 4)) - 1;
    read.mockResolvedValue([
      entry('TOTAL', `${previousYear}-01-01`, 80),
      entry('TOTAL', `${previousYear}-02-01`, 120, { changeAmount: 40 }),
      entry('TOTAL', today, 150, { changeAmount: 30 }),
    ]);
    render(<AssetStatsPage />);
    await screen.findByText('마지막 기록 자산');
    act(() => jest.mocked(subscribeToAssets).mock.calls.at(-1)![2]!([], { fromCache: false }));
    const profit = screen.getByText('자산 변동 차트').closest('section')!;
    fireEvent.click(within(profit).getByRole('button', { name: '월별' }));
    fireEvent.click(within(profit).getByRole('button', { name: '이전 변동 기간' }));
    expect(within(profit).getByText(`${previousYear}년`)).toBeInTheDocument();
    const chart = within(profit).getByTestId('bar-chart');
    expect(JSON.parse(chart.textContent!).datasets[0].data.slice(0, 3)).toEqual([0, 40, null]);
    fireEvent.click(screen.getByRole('button', { name: '6개월' }));
    expect(within(profit).getByTestId('bar-chart')).toBe(chart);
    expect(JSON.parse(chart.textContent!).datasets[0].data.slice(0, 3)).toEqual([0, 40, null]);
    expect(read).toHaveBeenCalledTimes(1);
  });
  it('paints the cached complete history on the first re-entry commit while verifying the server', async () => {
    mockScope.isSessionVerified = true;
    jest.mocked(peekAssetStatisticsHistory).mockReturnValue([entry('TOTAL', getTodayLocalDate(), 123456)]);
    const refresh = deferred<AssetHistoryEntry[]>();
    read.mockReturnValueOnce(refresh.promise);
    const commits: string[] = [];
    render(<Profiler id="cached-reentry" onRender={() => commits.push(document.body.textContent ?? '')}><AssetStatsPage /></Profiler>);
    expect(commits[0]).toContain('123,456');
    expect(screen.queryByText('최신 자산 이력 확인 중...')).not.toBeInTheDocument();
    expect(read).toHaveBeenCalledWith(expect.any(String), { cacheEpoch: 0 });
    fireEvent.click(screen.getByRole('button', { name: '월별' }));
    const toggle = screen.getByRole('button', { name: '월별 자산 변동' });
    fireEvent.click(toggle);
    await act(async () => refresh.resolve([entry('TOTAL', getTodayLocalDate(), 234567)]));
    expect(screen.getByText('234,567')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '월별 자산 변동' })).toBe(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.queryByText('최신 자산 이력 확인 중...')).not.toBeInTheDocument();
  });

  it.each(['focus', 'pageshow', 'online', 'visibilitychange', ANDROID_NATIVE_RESUME_EVENT])('revalidates on %s while keeping charts and coalescing pending resume events', async event => {
    mockScope.isSessionVerified = true;
    read.mockResolvedValueOnce([entry('TOTAL', getTodayLocalDate(), 100)]);
    render(<AssetStatsPage />);
    await screen.findByText('100');
    const chart = screen.getByTestId('chart');
    const refresh = deferred<AssetHistoryEntry[]>();
    read.mockReturnValueOnce(refresh.promise);
    fireEvent(event === 'visibilitychange' ? document : window, new Event(event));
    expect(read).toHaveBeenCalledTimes(2);
    expect(screen.getByText('100')).toBeInTheDocument();
    expect(screen.getByTestId('chart')).toBe(chart);
    fireEvent(window, new Event('focus'));
    fireEvent(window, new Event(ANDROID_NATIVE_RESUME_EVENT));
    fireEvent.click(screen.getByRole('button', { name: '6개월' }));
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => refresh.resolve([entry('TOTAL', getTodayLocalDate(), 200)]));
    expect(screen.getByText('200')).toBeInTheDocument();
    expect(screen.getByTestId('chart')).toBe(chart);
    expect(screen.getByRole('button', { name: '6개월' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('다음 달에 복귀하면 정상 계좌 구독은 유지하고 이력 기준 월만 바꾼다', async () => {
    jest.useFakeTimers({ now: new Date('2026-11-30T14:00:00Z') });
    try {
      mockScope.isSessionVerified = true;
      render(<AssetStatsPage />);
      await screen.findByText('데이터가 없습니다');
      expect(read.mock.calls[0][0]).toBe('2026-11-30');
      jest.setSystemTime(new Date('2026-11-30T15:00:01Z'));
      await act(async () => { fireEvent.focus(window); });
      expect(read.mock.calls.at(-1)?.[0]).toBe('2026-12-31');
      expect(subscribeToAssets).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps the last completed chart when background verification fails and retries without hiding it', async () => {
    mockScope.isSessionVerified = true;
    read.mockResolvedValueOnce([entry('TOTAL', getTodayLocalDate(), 123456)]);
    render(<AssetStatsPage />);
    await screen.findByText('123,456');
    const chart = screen.getByTestId('chart');
    read.mockRejectedValueOnce(new Error('offline'));
    fireEvent(window, new Event('focus'));
    await screen.findByText('최신 자산 이력을 확인하지 못했습니다. 이전 내역을 표시합니다.');
    expect(screen.getByText('123,456')).toBeInTheDocument();
    expect(screen.getByTestId('chart')).toBe(chart);
    const retry = deferred<AssetHistoryEntry[]>();
    read.mockReturnValueOnce(retry.promise);
    fireEvent.click(screen.getByRole('button', { name: '다시 시도' }));
    expect(screen.getByText('123,456')).toBeInTheDocument();
    expect(screen.getByTestId('chart')).toBe(chart);
    await act(async () => retry.resolve([entry('TOTAL', getTodayLocalDate(), 234567)]));
    expect(screen.getByText('234,567')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('does not replace history with a cached empty list and accepts a confirmed zero balance', async () => {
    mockScope.isSessionVerified = true;
    read.mockResolvedValue([entry('TOTAL', '2026-09-01', 123456)]);
    render(<AssetStatsPage />);
    await screen.findByText('123,456');
    const onSourceSnapshot = jest.mocked(subscribeToAssets).mock.calls.at(-1)![2]!;
    act(() => onSourceSnapshot([], { fromCache: true }));
    expect(screen.getByText('123,456')).toBeInTheDocument();
    act(() => onSourceSnapshot([], { fromCache: false }));
    expect(screen.getByText('현재 총 자산')).toBeInTheDocument();
    expect(screen.getByText('0')).toBeInTheDocument();
    expect(screen.queryByText('123,456')).not.toBeInTheDocument();
  });

  it.each(['목록 재시도', '자산 변경'])('[STAT-005] 실패한 자산 목록만 다시 구독한다 (%s)', async action => {
    mockScope.isSessionVerified = true;
    read.mockResolvedValue([entry('TOTAL', getTodayLocalDate(), 123456)]);
    render(<AssetStatsPage />);
    await screen.findByText('123,456');
    const watch = jest.mocked(subscribeToAssets);
    expect(watch).toHaveBeenCalledTimes(1);
    act(() => watch.mock.calls[0][3]!(new Error('offline')));
    expect(screen.getByText('현재 자산을 불러오지 못했습니다.')).toBeInTheDocument();
    if (action === '목록 재시도') fireEvent.click(screen.getByRole('button', { name: '다시 시도' }));
    else act(() => invalidateAssetStatisticsCache());
    await waitFor(() => expect(watch).toHaveBeenCalledTimes(2));
    act(() => watch.mock.calls[1][2]!([], { fromCache: false }));
    expect(screen.getByText('현재 총 자산')).toBeInTheDocument();
    const expectedReads = action === '목록 재시도' ? 1 : 2;
    expect(read).toHaveBeenCalledTimes(expectedReads);
    expect(getDividendSnapshot).toHaveBeenCalledTimes(expectedReads);
    expect(getDividendEventsByYear).toHaveBeenCalledTimes(expectedReads);
    expect(getAllStockHoldings).toHaveBeenCalledTimes(expectedReads);
  });
  it('restarts a pending history read after a successful portfolio change without exposing its obsolete error', async () => {
    mockScope.isSessionVerified = true;
    let rejectOld!: (reason: unknown) => void;
    read.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectOld = reject; }));
    render(<AssetStatsPage />);
    await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    read.mockResolvedValueOnce([entry('TOTAL', getTodayLocalDate(), 765432)]);
    act(() => invalidateAssetStatisticsCache());
    await screen.findByText('765,432');
    await act(async () => rejectOld(new Error('STATISTICS_SESSION_CHANGED')));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('765,432')).toBeInTheDocument();
    expect(read).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenLastCalledWith(expect.any(String), { cacheEpoch: 0 });
  });

  it('[STAT-005][STAT-006] keeps completed charts and selections when a late portfolio command invalidates statistics', async () => {
    mockScope.isSessionVerified = true;
    const today = getTodayLocalDate();
    read.mockResolvedValueOnce([entry('TOTAL', today, 100)]);
    jest.mocked(getDividendSnapshot).mockResolvedValueOnce(dividendSnapshot(1000));
    const commits: string[] = [];
    render(<Profiler id="late-portfolio-refresh" onRender={() => commits.push(document.body.textContent ?? '')}><AssetStatsPage /></Profiler>);
    await screen.findByText('1,000원');
    const asset: Asset = { id: 'cash', householdId: 'house-1', aggregateVersion: 1, name: '예금', type: 'savings',
      currentBalance: 120, currency: 'KRW', isActive: true, order: 0,
      createdAt: new Date(0), updatedAt: new Date(0), ownerRef: { kind: 'household' } };
    act(() => jest.mocked(subscribeToAssets).mock.calls.at(-1)![2]!([asset], { fromCache: false }));
    fireEvent.click(screen.getByRole('button', { name: '6개월' }));
    fireEvent.click(screen.getByRole('button', { name: '월별' }));
    const toggle = screen.getByRole('button', { name: '월별 자산 변동' });
    fireEvent.click(toggle);
    const trend = screen.getByTestId('chart');
    const bars = screen.getAllByTestId('bar-chart');
    const history = deferred<AssetHistoryEntry[]>();
    const dividend = deferred<DividendSnapshotData>();
    read.mockReturnValueOnce(history.promise);
    jest.mocked(getDividendSnapshot).mockReturnValueOnce(dividend.promise);
    commits.length = 0;

    act(() => invalidateAssetStatisticsCache());
    expect(commits.length).toBeGreaterThan(0);
    expect(subscribeToAssets).toHaveBeenCalledTimes(1);
    expect(commits.every(text => text.includes('현재 총 자산') && text.includes('120') && !text.includes('불러오는 중'))).toBe(true);
    expect(screen.getByTestId('chart')).toBe(trend);
    screen.getAllByTestId('bar-chart').forEach((bar, index) => expect(bar).toBe(bars[index]));
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: '6개월' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('1,000원')).toBeInTheDocument();

    await act(async () => { history.resolve([entry('TOTAL', today, 200)]); dividend.resolve(dividendSnapshot(2000)); });
    expect(screen.getByText('2,000원')).toBeInTheDocument();
    expect(screen.getByText('120')).toBeInTheDocument();
    act(() => jest.mocked(subscribeToAssets).mock.calls.at(-1)![2]!([{ ...asset, currentBalance: 220 }], { fromCache: false }));
    expect(screen.getByText('220')).toBeInTheDocument();
    expect(screen.getByTestId('chart')).toBe(trend);
    screen.getAllByTestId('bar-chart').forEach((bar, index) => expect(bar).toBe(bars[index]));
    expect(screen.getByRole('button', { name: '월별 자산 변동' })).toBe(toggle);
  });

  it('[STAT-006] refreshes only the selected dividend year while preserving its completed chart', async () => {
    mockScope.isSessionVerified = true;
    read.mockResolvedValue([]);
    jest.mocked(getDividendSnapshot).mockResolvedValueOnce(dividendSnapshot(1000))
      .mockResolvedValueOnce(dividendSnapshot(2000));
    render(<AssetStatsPage />);
    await screen.findByText('1,000원');
    const year = jest.mocked(getDividendSnapshot).mock.calls[0][0];
    const card = screen.getByText('배당금 현황').closest('.rounded-2xl') as HTMLElement;
    fireEvent.click(within(card).getAllByRole('button')[0]);
    await screen.findByText('2,000원');
    const canvas = within(card).getByTestId('bar-chart');
    const refreshedYear = deferred<DividendSnapshotData>();
    jest.mocked(getDividendSnapshot).mockReturnValueOnce(refreshedYear.promise);
    act(() => invalidateAssetStatisticsCache());
    expect(within(card).getByText(`${year - 1}년`)).toBeInTheDocument();
    expect(within(card).getByText('2,000원')).toBeInTheDocument();
    expect(within(card).getByTestId('bar-chart')).toBe(canvas);
    await act(async () => refreshedYear.resolve(dividendSnapshot(4000)));
    expect(within(card).getByText('4,000원')).toBeInTheDocument();
    expect(jest.mocked(getDividendSnapshot).mock.calls.map(([value]) => value)).toEqual([year, year - 1, year - 1]);
    expect(getAllStockHoldings).toHaveBeenCalledTimes(3);
    expect(getDividendEventsByYear).toHaveBeenCalledTimes(3);
  });

  it('[STAT-005] keeps completed dividends during a failed refresh and recovers without replacing the canvas', async () => {
    mockScope.isSessionVerified = true;
    read.mockResolvedValue([entry('TOTAL', getTodayLocalDate(), 100)]);
    jest.mocked(getDividendSnapshot).mockResolvedValueOnce(dividendSnapshot(1000));
    render(<AssetStatsPage />);
    await screen.findByText('1,000원');
    const bars = screen.getAllByTestId('bar-chart');
    const dividend = deferred<DividendSnapshotData>();
    jest.mocked(getDividendSnapshot).mockReturnValueOnce(dividend.promise);
    fireEvent(window, new Event('focus'));
    fireEvent(document, new Event('visibilitychange'));
    expect(getDividendSnapshot).toHaveBeenCalledTimes(2);
    expect(screen.getByText('1,000원')).toBeInTheDocument();
    screen.getAllByTestId('bar-chart').forEach((bar, index) => expect(bar).toBe(bars[index]));
    await act(async () => dividend.reject(new Error('offline')));
    expect(screen.getByText('최신 배당금을 확인하지 못했습니다. 이전 내역을 표시합니다.')).toBeInTheDocument();
    expect(screen.getByText('1,000원')).toBeInTheDocument();
    jest.mocked(getDividendSnapshot).mockResolvedValueOnce(dividendSnapshot(3333));
    fireEvent(window, new Event('focus'));
    await screen.findByText('3,333원');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    screen.getAllByTestId('bar-chart').forEach((bar, index) => expect(bar).toBe(bars[index]));
  });

  it('[STAT-005] revalidates chart values on resume and picks up a corrected earlier balance even when the total is unchanged', async () => {
    mockScope.isSessionVerified = true;
    const history = [entry('TOTAL', '2020-01-01', 100), entry('TOTAL', getTodayLocalDate(), 300)];
    read.mockResolvedValueOnce(history);
    render(<AssetStatsPage />);
    fireEvent.click(await screen.findByRole('button', { name: '전체 기간' }));
    const initialChart = mockTrendOptions.mock.calls.at(-1)![1];
    expect(initialChart.datasets[0].data).toEqual([100, 300]);

    read.mockResolvedValueOnce(history.map(row => ({ ...row, memo: 'updated' })));
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(read).toHaveBeenCalledTimes(2);
    expect(mockTrendOptions.mock.calls.at(-1)![1]).toBe(initialChart);

    read.mockResolvedValueOnce([{ ...history[0], balance: 0 }, history[1]]);
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(read).toHaveBeenCalledTimes(3);
    expect(JSON.parse(screen.getByTestId('chart').textContent!).datasets[0].data).toEqual([0, 300]);
  });

  it('avoids rebuilding charts for identical confirmed assets but accepts changed values even with the same version', async () => {
    mockScope.isSessionVerified = true;
    read.mockResolvedValue([entry('TOTAL', getTodayLocalDate(), 100)]);
    render(<AssetStatsPage />);
    await screen.findByText('100');
    const onSourceSnapshot = jest.mocked(subscribeToAssets).mock.calls.at(-1)![2]!;
    const asset: Asset = { id: 'stock', householdId: 'house-1', aggregateVersion: 1, name: '증권',
      type: 'stock', currentBalance: 100, currency: 'KRW', isActive: true, order: 0,
      createdAt: new Date(0), updatedAt: new Date(0), ownerRef: { kind: 'household' } };
    act(() => onSourceSnapshot([asset], { fromCache: false }));
    expect(screen.getByText('현재 총 자산')).toBeInTheDocument();
    const renders = mockTrendOptions.mock.calls.length;
    act(() => onSourceSnapshot([{ ...asset, ownerRef: { kind: 'household' }, createdAt: new Date(0) }], { fromCache: false }));
    expect(mockTrendOptions).toHaveBeenCalledTimes(renders);
    act(() => onSourceSnapshot([{ ...asset, currentBalance: 200 }], { fromCache: false }));
    expect(screen.getByText('200')).toBeInTheDocument();
    expect(JSON.parse(screen.getByTestId('chart').textContent!).datasets[0].data.at(-1)).toBe(200);
    act(() => onSourceSnapshot([{ ...asset, isActive: false }], { fromCache: false }));
    expect(screen.getByText('0')).toBeInTheDocument();
  });
  it('[DIV-002] 계좌 삭제·복원·같은 금액의 계좌 교체는 구독 자료만으로 예상 배당 수량에 반영한다', async () => {
    mockScope.isSessionVerified = true;
    const today = getTodayLocalDate();
    const date = today.slice(0, 4) + '-12-31';
    const account: Asset = {
      id: 'a', householdId: 'house-1', aggregateVersion: 1, name: '증권', type: 'stock',
      currentBalance: 100, currency: 'KRW', isActive: true, order: 0,
      createdAt: new Date(0), updatedAt: new Date(0),
    };
    const other = { ...account, id: 'b' };
    jest.mocked(getAllStockHoldings).mockResolvedValue([
      { assetId: 'a', stockCode: 'ETF', quantity: 2 },
      { assetId: 'b', stockCode: 'ETF', quantity: 3 },
    ] as never);
    jest.mocked(getDividendEventsByYear).mockResolvedValue([{
      id: 'id', eventId: 'future', stockCode: 'ETF', stockName: '배당주', householdId: 'house-1',
      paymentYear: Number(today.slice(0, 4)), recordDate: date, paymentDate: date, status: 'announced',
      perShareAmount: 100, eligibleQuantity: null, totalAmount: null,
    }]);
    render(<AssetStatsPage />);
    await screen.findByText('배당금 현황');
    const snapshot = jest.mocked(subscribeToAssets).mock.calls.at(-1)![2]!;
    const total = () => screen.getByTestId('annual-dividend').textContent;
    await act(async () => snapshot([], { fromCache: true }));
    expect(total()).toBe('조회 중');
    const show = (assets: Asset[], expected: string) => {
      act(() => snapshot(assets, { fromCache: false }));
      expect(total()).toBe(expected);
    };
    show([account, other], '500원');
    show([account, { ...other, isActive: false }], '200원');
    show([account, other], '500원');
    show([account], '200원');
    show([other], '300원');
    show([], '0원');
    show([{ ...account, type: 'savings' }], '0원');
    for (const source of [subscribeToAssets, getAllStockHoldings, getDividendSnapshot, getDividendEventsByYear]) {
      expect(source).toHaveBeenCalledTimes(1);
    }
  });
  it('preserves profit inputs when names or type balances change without changing the total', async () => {
    mockScope.isSessionVerified = true;
    read.mockResolvedValue([entry('TOTAL', getTodayLocalDate(), 100)]);
    render(<AssetStatsPage />);
    await screen.findByText('100');
    const onSourceSnapshot = jest.mocked(subscribeToAssets).mock.calls.at(-1)![2]!;
    const stock: Asset = { id: 'stock', householdId: 'house-1', aggregateVersion: 1, name: '증권',
      type: 'stock', currentBalance: 100, currency: 'KRW', isActive: true, order: 0,
      createdAt: new Date(0), updatedAt: new Date(0), ownerRef: { kind: 'household' } };
    await act(async () => onSourceSnapshot([stock], { fromCache: false }));
    const renders = mockBarInputs.mock.calls.length;
    const trend = mockTrendOptions.mock.calls.at(-1)![1];
    act(() => onSourceSnapshot([{ ...stock, name: '새 이름' }], { fromCache: false }));
    expect(mockBarInputs).toHaveBeenCalledTimes(renders);
    expect(mockTrendOptions.mock.calls.at(-1)![1]).toBe(trend);
    act(() => onSourceSnapshot([
      { ...stock, currentBalance: 60 },
      { ...stock, id: 'savings', type: 'savings', currentBalance: 40 },
    ], { fromCache: false }));
    expect(mockBarInputs).toHaveBeenCalledTimes(renders);
    fireEvent.click(screen.getByRole('button', { name: '주식' }));
    expect(JSON.parse(screen.getByTestId('chart').textContent!).datasets.at(-1).data.at(-1)).toBe(60);
    act(() => onSourceSnapshot([{ ...stock, currentBalance: 200 }], { fromCache: false }));
    expect(screen.getByText('200')).toBeInTheDocument();
    expect(mockBarInputs.mock.calls.length).toBeGreaterThan(renders);
    expect(read).toHaveBeenCalledTimes(1);
  });
  it('failure stays distinct from NoData and zero and supports retry', async () => {
    mockScope.isSessionVerified = true; read.mockRejectedValueOnce(new Error('offline'));
    render(<AssetStatsPage />);
    await screen.findByRole('alert');
    expect(screen.queryByText('0원')).not.toBeInTheDocument();
    expect(screen.queryByText('데이터가 없습니다')).not.toBeInTheDocument();
    expect(screen.queryByText('배당금 현황')).not.toBeInTheDocument();
    expect(getDividendSnapshot).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '다시 시도' }));
    await screen.findByText('데이터가 없습니다');
  });

  it('starts every dividend input while history is pending and displays the result without rereading', async () => {
    mockScope.isSessionVerified = true;
    const history = deferred<AssetHistoryEntry[]>();
    read.mockReturnValueOnce(history.promise);
    jest.mocked(getDividendSnapshot).mockResolvedValueOnce(dividendSnapshot(4321));
    render(<AssetStatsPage />);

    await waitFor(() => expect(getDividendSnapshot).toHaveBeenCalledTimes(1));
    expect(read).toHaveBeenCalledTimes(1);
    expect(getAllStockHoldings).toHaveBeenCalledTimes(1);
    expect(getDividendEventsByYear).toHaveBeenCalledTimes(1);
    expect(screen.getByText('불러오는 중...')).toBeInTheDocument();
    expect(screen.queryByText('배당금 현황')).not.toBeInTheDocument();
    expect(screen.queryByTestId('bar-chart')).not.toBeInTheDocument();

    fireEvent(window, new Event('focus'));
    fireEvent(document, new Event('visibilitychange'));
    expect(getDividendSnapshot).toHaveBeenCalledTimes(1);

    await act(async () => history.resolve([]));
    await screen.findByText('4,321원');
    expect(screen.getByText('배당금 현황')).toBeInTheDocument();
    expect(getAllStockHoldings).toHaveBeenCalledTimes(1);
    expect(getDividendSnapshot).toHaveBeenCalledTimes(1);
    expect(getDividendEventsByYear).toHaveBeenCalledTimes(1);

    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(getDividendSnapshot).toHaveBeenCalledTimes(2));
  });

  it.each(['household', 'member', 'remote epoch'] as const)('discards pending dividend read after %s changes', async change => {
    mockScope.isSessionVerified = true;
    const oldHistory = deferred<AssetHistoryEntry[]>();
    const oldDividend = deferred<DividendSnapshotData>();
    read.mockReturnValueOnce(oldHistory.promise);
    jest.mocked(getDividendSnapshot).mockReturnValueOnce(oldDividend.promise)
      .mockResolvedValueOnce(dividendSnapshot(2222));
    const { rerender } = render(<AssetStatsPage />);
    await waitFor(() => expect(getDividendSnapshot).toHaveBeenCalledTimes(1));

    mockScope = change === 'household' ? { ...mockScope, householdKey: 'house-2' }
      : change === 'member' ? { ...mockScope, currentMember: { id: 'member-2' } }
      : { ...mockScope, remoteReadEpoch: 1 };
    rerender(<AssetStatsPage />);
    await screen.findByText('2,222원');
    expect(getDividendSnapshot).toHaveBeenCalledTimes(2);

    await act(async () => {
      oldDividend.resolve(dividendSnapshot(987654));
      oldHistory.resolve([entry('TOTAL', getTodayLocalDate(), 999999)]);
    });
    expect(screen.getByText('2,222원')).toBeInTheDocument();
    expect(screen.queryByText('987,654원')).not.toBeInTheDocument();
    expect(screen.queryByText('999,999')).not.toBeInTheDocument();
    expect(getDividendSnapshot).toHaveBeenCalledTimes(2);
  });

  it('retains an early dividend read failure until the history display gate opens', async () => {
    mockScope.isSessionVerified = true;
    const history = deferred<AssetHistoryEntry[]>();
    read.mockReturnValueOnce(history.promise);
    jest.mocked(getAllStockHoldings).mockRejectedValueOnce(new Error('holdings unavailable'));
    render(<AssetStatsPage />);
    await waitFor(() => expect(getDividendSnapshot).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    await act(async () => history.resolve([]));
    await screen.findByText('배당금 정보를 불러오지 못했습니다.');
    expect(getAllStockHoldings).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('0원')).not.toBeInTheDocument();
  });

  it('reads fresh dividends when returning to the initial year', async () => {
    mockScope.isSessionVerified = true;
    jest.mocked(getDividendSnapshot).mockResolvedValueOnce(dividendSnapshot(1000))
      .mockResolvedValueOnce(dividendSnapshot(2000))
      .mockResolvedValueOnce(dividendSnapshot(3333));
    render(<AssetStatsPage />);
    await screen.findByText('1,000원');
    const initialYear = jest.mocked(getDividendSnapshot).mock.calls[0][0];
    const card = screen.getByText('배당금 현황').closest('.rounded-2xl') as HTMLElement;

    fireEvent.click(within(card).getAllByRole('button')[0]);
    await screen.findByText('2,000원');
    fireEvent.click(within(card).getAllByRole('button')[1]);
    await screen.findByText('3,333원');

    expect(jest.mocked(getDividendSnapshot).mock.calls.map(([year]) => year)).toEqual([initialYear, initialYear - 1, initialYear]);
    expect(getAllStockHoldings).toHaveBeenCalledTimes(3);
    expect(getDividendEventsByYear).toHaveBeenCalledTimes(3);
    expect(screen.queryByText('1,000원')).not.toBeInTheDocument();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it.each(['household', 'member', 'remote epoch'] as const)('does not expose an already completed dividend read to a new %s while old history is pending', async change => {
    mockScope.isSessionVerified = true;
    const oldHistory = deferred<AssetHistoryEntry[]>();
    read.mockReturnValueOnce(oldHistory.promise);
    jest.mocked(getDividendSnapshot).mockResolvedValueOnce(dividendSnapshot(987654))
      .mockResolvedValueOnce(dividendSnapshot(2222));
    const commits: string[] = [];
    const page = () => <Profiler id="completed-dividend-read" onRender={() => commits.push(document.body.textContent ?? '')}><AssetStatsPage /></Profiler>;
    const { rerender } = render(page());
    // Complete all immediate dividend inputs while keeping history unresolved.
    await act(async () => {});
    expect(getDividendSnapshot).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('배당금 현황')).not.toBeInTheDocument();

    mockScope = change === 'household' ? { ...mockScope, householdKey: 'house-2' }
      : change === 'member' ? { ...mockScope, currentMember: { id: 'member-2' } }
      : { ...mockScope, remoteReadEpoch: 1 };
    commits.length = 0;
    rerender(page());
    await screen.findByText('2,222원');
    await act(async () => oldHistory.resolve([]));

    expect(commits.length).toBeGreaterThan(0);
    expect(commits.every(text => !text.includes('987,654'))).toBe(true);
    expect(screen.getByText('2,222원')).toBeInTheDocument();
    expect(getDividendSnapshot).toHaveBeenCalledTimes(2);
  });

  it.each(['resolve', 'reject'] as const)('does not render or leave an unhandled %s after unmounting a pending dividend read', async outcome => {
    mockScope.isSessionVerified = true;
    const history = deferred<AssetHistoryEntry[]>();
    const dividend = deferred<DividendSnapshotData>();
    read.mockReturnValueOnce(history.promise);
    jest.mocked(getDividendSnapshot).mockReturnValueOnce(dividend.promise);
    const onRender = jest.fn();
    const unhandled = jest.fn();
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    window.addEventListener('unhandledrejection', unhandled);
    try {
      const { container, unmount } = render(<Profiler id="unmounted-dividend-read" onRender={onRender}><AssetStatsPage /></Profiler>);
      await waitFor(() => expect(getDividendSnapshot).toHaveBeenCalledTimes(1));
      unmount();
      const committedBeforeCompletion = onRender.mock.calls.length;

      await act(async () => {
        if (outcome === 'resolve') dividend.resolve(dividendSnapshot(987654));
        else dividend.reject(new Error('late dividend failure'));
        history.resolve([]);
        await new Promise<void>(resolve => setTimeout(resolve, 0));
      });

      expect(container).toBeEmptyDOMElement();
      expect(onRender).toHaveBeenCalledTimes(committedBeforeCompletion);
      expect(unhandled).not.toHaveBeenCalled();
      expect(consoleError).not.toHaveBeenCalled();
      fireEvent(window, new Event('focus'));
      expect(getDividendSnapshot).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('unhandledrejection', unhandled);
      consoleError.mockRestore();
    }
  });
});
