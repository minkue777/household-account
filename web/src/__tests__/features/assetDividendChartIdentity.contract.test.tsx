import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import AssetDividendChart from '@/components/assets/AssetDividendChart';
import { getAllStockHoldings } from '@/lib/assetService';
import { getDividendEventsByYear, getDividendSnapshot } from '@/platform/reporting/dividendRecords';
import { clearClientSessionScope, setClientSessionScope } from '@/composition/clientSessionScope';
import { getSeoulCalendarParts, getTodayLocalDate } from '@/lib/utils/date';

jest.mock('@/lib/assetService', () => ({ getAllStockHoldings: jest.fn() }));
jest.mock('@/platform/reporting/dividendRecords', () => ({ getDividendEventsByYear: jest.fn(), getDividendSnapshot: jest.fn() }));
jest.mock('@/lib/utils/date', () => ({ getSeoulCalendarParts: jest.fn(() => ({ year: 2026, month: 9, day: 6 })), getTodayLocalDate: jest.fn(() => '2026-09-06') }));
const activeAccounts = new Set(['stock-account']);
const mockDividendOptions = jest.fn();
jest.mock('react-chartjs-2', () => ({ Bar: ({ data, options }: { data: unknown; options: unknown }) => {
  mockDividendOptions(options);
  return <pre data-testid="dividend-chart">{JSON.stringify(data)}</pre>;
} }));

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(getSeoulCalendarParts).mockReturnValue({ year: 2026, month: 9, day: 6 });
  jest.mocked(getTodayLocalDate).mockReturnValue('2026-09-06');
  setClientSessionScope({ principalUid: 'uid', memberId: 'member', householdId: 'house', sessionGeneration: 1 });
});
afterEach(clearClientSessionScope);

test('[DIV-001][DIV-002] 계좌 조회 오류·삭제·복원 시 월 상세와 막대에서 예상만 바뀌고 확정 내역을 보존한다', async () => {
  jest.mocked(getAllStockHoldings).mockResolvedValue([
    { assetId: 'stock-account', stockCode: 'ETF', quantity: 2 },
    { assetId: 'other', stockCode: 'ETF', quantity: 3 },
  ] as never);
  const monthlyData = Array(12).fill(0);
  monthlyData[8] = 700;
  const paid = { stockCode: 'ETF', stockName: '지급 완료', paymentDate: '2026-09-01', perShareAmount: 100, quantity: 7, totalAmount: 700 };
  jest.mocked(getDividendSnapshot).mockResolvedValue({ monthlyData, events: { paid } });
  jest.mocked(getDividendEventsByYear).mockResolvedValue([{
    eventId: 'future', stockCode: 'ETF', stockName: '미래 공시', status: 'announced',
    recordDate: '2026-09-10', paymentDate: '2026-09-20', perShareAmount: 100, totalAmount: null,
  }] as never);
  const { rerender } = render(<AssetDividendChart activeStockAccountIds={undefined} accountReadFailed />);
  await screen.findByText('조회 실패');
  expect(screen.queryByTestId('dividend-chart')).not.toBeInTheDocument();
  rerender(<AssetDividendChart activeStockAccountIds={activeAccounts} />);
  expect(screen.getByTestId('annual-dividend')).toHaveTextContent('900원');
  act(() => mockDividendOptions.mock.calls.at(-1)![0].onClick({}, [{ index: 8 }]));
  expect(screen.getByText('2주')).toBeVisible();
  rerender(<AssetDividendChart activeStockAccountIds={new Set()} />);
  expect(screen.queryByText('미래 공시')).not.toBeInTheDocument();
  expect(screen.getByText('지급 완료')).toBeVisible();
  expect(screen.getByTestId('annual-dividend')).toHaveTextContent('700원');
  const chart = JSON.parse(screen.getByTestId('dividend-chart').textContent!);
  expect(chart.datasets[0].data).toEqual(monthlyData);
  expect(chart.datasets[1].data[8]).toBe(0);
  rerender(<AssetDividendChart activeStockAccountIds={new Set(['stock-account', 'other'])} />);
  expect(screen.getByText('5주')).toBeVisible();
  expect(screen.getByTestId('annual-dividend')).toHaveTextContent('1,200원');
  expect(getAllStockHoldings).toHaveBeenCalledTimes(1);
});

describe('[DIV-001][DIV-002] 연도 변경과 조회 복구', () => {
  const snapshot = { monthlyData: [12345, ...Array(11).fill(0)], events: {} };
  beforeEach(() => {
    jest.mocked(getAllStockHoldings).mockResolvedValue([]);
    jest.mocked(getDividendSnapshot).mockResolvedValue(snapshot);
    jest.mocked(getDividendEventsByYear).mockResolvedValue([]);
  });

  test.each([
    ['보유 종목', jest.mocked(getAllStockHoldings)],
    ['확정 배당', jest.mocked(getDividendSnapshot)],
    ['예상 배당', jest.mocked(getDividendEventsByYear)],
  ] as const)('%s 첫 조회가 실패하면 부분 합계를 숨기고 화면 복귀 시 다시 조회한다', async (_, source) => {
    source.mockRejectedValueOnce(new Error('offline'));
    render(<AssetDividendChart activeStockAccountIds={activeAccounts} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('배당금 정보를 불러오지 못했습니다.');
    expect(screen.getByText('조회 실패')).toBeInTheDocument();
    expect(screen.queryByTestId('dividend-chart')).not.toBeInTheDocument();
    expect(screen.queryByText(/^(데이터 없음|0원|12,345원)$/)).not.toBeInTheDocument();

    fireEvent.focus(window);
    expect(await screen.findByText('12,345원')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  test('배당 조회에 실패하면 직접 재시도하고 연결 복구와 화면 복귀가 겹쳐도 한 번만 갱신한다', async () => {
    jest.mocked(getDividendSnapshot).mockRejectedValueOnce(new Error('offline'));
    render(<AssetDividendChart activeStockAccountIds={activeAccounts} />);
    fireEvent.click(await screen.findByRole('button', { name: '다시 시도' }));
    expect(await screen.findByText('12,345원')).toBeVisible();
    expect(getDividendSnapshot).toHaveBeenCalledTimes(2);
    await act(async () => {
      window.dispatchEvent(new Event('online'));
      window.dispatchEvent(new Event('pageshow'));
    });
    expect(getDividendSnapshot).toHaveBeenCalledTimes(3);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  test('같은 연도 갱신 실패 시 기존 금액을 보존하되 이후 실제 빈 응답은 반영한다', async () => {
    render(<AssetDividendChart activeStockAccountIds={activeAccounts} />);
    await screen.findByText('12,345원');
    jest.mocked(getDividendSnapshot).mockRejectedValueOnce(new Error('offline')).mockResolvedValue(null);
    fireEvent.focus(window);
    expect(await screen.findByRole('alert')).toHaveTextContent('이전 내역을 표시합니다.');
    expect(screen.getByText('12,345원')).toBeInTheDocument();
    expect(screen.getByTestId('dividend-chart')).toBeInTheDocument();

    fireEvent.focus(window);
    await screen.findByText('데이터 없음');
    expect(screen.queryByText('12,345원')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  test.each(['성공', '실패'])('연도 전환 전 시작한 조회가 뒤늦게 %s해도 새 연도 내역을 유지한다', async outcome => {
    let finish!: () => void;
    jest.mocked(getDividendSnapshot).mockReturnValueOnce(new Promise((resolve, reject) => {
      finish = () => outcome === '성공' ? resolve(null) : reject(new Error('offline'));
    }));
    render(<AssetDividendChart activeStockAccountIds={activeAccounts} />);
    expect(screen.getByText('조회 중')).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button')[0]);
    await screen.findByText('12,345원');
    expect(getDividendSnapshot).toHaveBeenLastCalledWith(2025);
    await act(async () => finish());
    expect(screen.getByText('2025년')).toBeInTheDocument();
    expect(screen.getByText('12,345원')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

test('[DIV-002][DIV-004] 기준일 당일 예상은 유지하고 확정된 동일 이벤트·기준일이 지난 예상만 제외한다', async () => {
  jest.mocked(getAllStockHoldings).mockResolvedValue([{ assetId: 'stock-account', stockCode: 'ETF', holdingType: 'stock', quantity: 2 }] as never);
  jest.mocked(getDividendSnapshot).mockResolvedValue({ monthlyData: Array(12).fill(0), events: { confirmed: { stockCode: 'ETF', stockName: 'ETF', paymentDate: '2026-09-20', perShareAmount: 100, quantity: 2, totalAmount: 200 } } } as never);
  const event = { stockCode: 'ETF', stockName: 'ETF', status: 'announced', recordDate: '2026-09-10', paymentDate: '2026-09-20', perShareAmount: 100, totalAmount: null };
  jest.mocked(getDividendEventsByYear).mockResolvedValue([
    { ...event, eventId: 'confirmed' },
    { ...event, eventId: 'different-disclosure' },
    { ...event, eventId: 'today', recordDate: '2026-09-06', perShareAmount: 900 },
    { ...event, eventId: 'past', recordDate: '2026-09-05', perShareAmount: 9000 },
  ] as never);
  const { rerender } = render(<AssetDividendChart activeStockAccountIds={activeAccounts} />);
  await waitFor(() => {
    const data = JSON.parse(screen.getByTestId('dividend-chart').textContent!);
    expect(data.datasets[1].data[8]).toBe(2000);
  });
  expect(getDividendEventsByYear).toHaveBeenCalledWith(2026);
  expect(mockDividendOptions.mock.calls.at(-1)![0].animation).toEqual({ duration: 150 });
  const scale = mockDividendOptions.mock.calls.at(-1)![0].scales.y;
  expect(scale.title.text).toBe('(만원)');
  expect([0, 5000, 10000, 15000].map(value => scale.ticks.callback(value))).toEqual([0, 0.5, 1, 1.5]);
  const renders = mockDividendOptions.mock.calls.length;
  rerender(<AssetDividendChart activeStockAccountIds={activeAccounts} />);
  expect(mockDividendOptions).toHaveBeenCalledTimes(renders);
});

test('uses the year at entry when a new year begins without reloading the application', async () => {
  jest.mocked(getAllStockHoldings).mockResolvedValue([]);
  jest.mocked(getDividendSnapshot).mockResolvedValue(null);
  jest.mocked(getDividendEventsByYear).mockResolvedValue([]);
  const { unmount } = render(<AssetDividendChart activeStockAccountIds={activeAccounts} />);
  await screen.findByText('2026년');
  unmount();

  jest.mocked(getSeoulCalendarParts).mockReturnValue({ year: 2027, month: 1, day: 1 });
  render(<AssetDividendChart activeStockAccountIds={activeAccounts} />);
  await waitFor(() => expect(getDividendSnapshot).toHaveBeenLastCalledWith(2027));
  expect(screen.getByText('2027년')).toBeInTheDocument();
});

test('[DIV-001] 12월 말 확정된 1월 배당 6건을 연간 집계 전·도중·완료 후 한 번씩 표시한다', async () => {
  jest.mocked(getSeoulCalendarParts).mockReturnValue({ year: 2026, month: 12, day: 31 });
  jest.mocked(getTodayLocalDate).mockReturnValue('2026-12-31');
  jest.mocked(getAllStockHoldings).mockResolvedValue([]);
  const events = Array.from({ length: 6 }, (_, i) => ({
    id: `doc-${i}`, eventId: `event-${i}`, householdId: 'house', stockCode: `ETF${i}`, stockName: `종목 ${i}`,
    recordDate: '2026-12-30', paymentYear: 2027, paymentDate: i === 0 ? '2027-01-04' : '2027-01-05',
    perShareAmount: 100, eligibleQuantity: i + 2, totalAmount: (i + 2) * 100, status: 'fixed' as const,
  }));
  jest.mocked(getDividendEventsByYear).mockImplementation(async year => year === 2027 ? events : []);
  jest.mocked(getDividendSnapshot).mockResolvedValue(null);
  const { rerender } = render(<AssetDividendChart activeStockAccountIds={activeAccounts} />);
  await screen.findByText('데이터 없음');
  fireEvent.click(screen.getByRole('button', { name: '다음 배당 연도' }));
  await screen.findByText('2,700원');
  act(() => mockDividendOptions.mock.calls.at(-1)![0].onClick({}, [{ index: 0 }]));

  function checkJanuary() {
    const chart = JSON.parse(screen.getByTestId('dividend-chart').textContent!);
    expect(chart.datasets[0].data).toEqual([2700, ...Array(11).fill(0)]);
    expect(chart.datasets[1].data).toEqual(Array(12).fill(0));
    expect(screen.getAllByText('2,700원')).toHaveLength(2);
    expect(screen.getAllByRole('listitem')).toHaveLength(6);
    for (const event of events) {
      expect(screen.getByText(event.stockName)).toBeVisible();
      expect(screen.getByText(`${event.eligibleQuantity}주`)).toBeVisible();
    }
  }
  checkJanuary();
  expect(screen.getByText('200원')).toHaveClass('text-[#d0575f]');

  for (const count of [1, 6]) {
    jest.mocked(getTodayLocalDate).mockReturnValue(count === 1 ? '2027-01-04' : '2027-01-05');
    const paid = events.slice(0, count);
    jest.mocked(getDividendSnapshot).mockResolvedValue({
      monthlyData: [paid.reduce((sum, e) => sum + e.totalAmount, 0), ...Array(11).fill(0)],
      events: Object.fromEntries(paid.map(e => [e.eventId, { ...e, quantity: e.eligibleQuantity, status: 'paid' as const }])),
    });
    rerender(<AssetDividendChart activeStockAccountIds={activeAccounts} revision={count} />);
    await waitFor(() => expect(screen.getByText(count === 1 ? '200원' : '700원')).toHaveClass('text-[#ce1f2d]'));
    checkJanuary();
    if (count === 1) expect(screen.getByText('700원')).toHaveClass('text-[#d0575f]');
  }
});

test('[DIV-001][DIV-002] keeps canonical monthly totals and adds only eligible rounded estimates to their payment month', async () => {
  jest.mocked(getAllStockHoldings).mockResolvedValue([
    { assetId: 'stock-account', stockCode: ' etf ', holdingType: 'stock', quantity: 2 },
    { assetId: 'stock-account', stockCode: 'ETF', holdingType: 'stock', quantity: 3 },
  ] as never);
  const monthlyData = Array(12).fill(0);
  monthlyData[8] = 700;
  monthlyData[9] = 80;
  jest.mocked(getDividendSnapshot).mockResolvedValue({
    monthlyData,
    events: {
      confirmed: { stockCode: 'ETF', stockName: '확정', paymentDate: '2026-09-20', perShareAmount: 10, quantity: 2, totalAmount: 20 },
    },
  });
  const event = {
    stockCode: 'ETF', stockName: '예상', status: 'announced', recordDate: '2026-09-10',
    paymentDate: '2026-09-20', perShareAmount: 10.1, totalAmount: null,
  };
  jest.mocked(getDividendEventsByYear).mockResolvedValue([
    { ...event, eventId: 'september' },
    { ...event, eventId: 'october', paymentDate: '2026-10-20', perShareAmount: 11.7 },
    { ...event, eventId: 'confirmed' },
    { ...event, eventId: 'fixed', status: 'fixed' },
    { ...event, eventId: 'already-totaled', totalAmount: 0 },
    { ...event, eventId: 'today', recordDate: '2026-09-06' },
    { ...event, eventId: 'missing-record-date', recordDate: '' },
    { ...event, eventId: 'no-holding', stockCode: 'OTHER' },
    { ...event, eventId: 'zero-dividend', perShareAmount: 0 },
    { ...event, eventId: 'another-year', paymentDate: '2027-09-20' },
    { ...event, eventId: 'invalid-month', paymentDate: '2026-13-20' },
    { ...event, eventId: 'missing-month', paymentDate: '2026-invalid-20' },
  ] as never);

  render(<AssetDividendChart activeStockAccountIds={activeAccounts} />);
  await screen.findByText('941원');
  const chart = JSON.parse(screen.getByTestId('dividend-chart').textContent!);
  expect(chart.datasets[0].data).toEqual(monthlyData);
  expect(chart.datasets[1].data).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 102, 59, 0, 0]);
});

test('[T-DIV-005][DIV-002] 월말 기준일에도 다음 달 예상 막대·상세를 표시하고 확정 수량으로 중복 없이 교체한다', async () => {
  jest.mocked(getSeoulCalendarParts).mockReturnValue({ year: 2026, month: 11, day: 30 });
  jest.mocked(getTodayLocalDate).mockReturnValue('2026-11-30');
  jest.mocked(getAllStockHoldings).mockResolvedValue([{ assetId: 'stock-account', stockCode: 'ETF', holdingType: 'stock', quantity: 100 }] as never);
  jest.mocked(getDividendSnapshot).mockResolvedValue(null);
  jest.mocked(getDividendEventsByYear).mockResolvedValue([{
    eventId: 'month-end', stockCode: 'ETF', stockName: '월말 ETF', status: 'announced',
    recordDate: '2026-11-30', paymentDate: '2026-12-02', perShareAmount: 120, totalAmount: null,
  }] as never);
  const { rerender } = render(<AssetDividendChart activeStockAccountIds={activeAccounts} />);
  await waitFor(() => expect(JSON.parse(screen.getByTestId('dividend-chart').textContent!).datasets[1].data[11]).toBe(12_000));
  act(() => mockDividendOptions.mock.calls.at(-1)![0].onClick({}, [{ index: 11 }]));
  expect(screen.getByText('12월 배당금')).toBeInTheDocument();
  expect(screen.getByText('예상 배당금')).toBeInTheDocument();
  expect(screen.getByText('100주')).toBeInTheDocument();

  // 두 조회의 시점이 달라 announced가 남아 있어도 확정 이벤트 ID가 우선합니다.
  const monthlyData = Array(12).fill(0);
  monthlyData[11] = 9_600;
  jest.mocked(getDividendSnapshot).mockResolvedValue({ monthlyData, events: {
    'month-end': { stockCode: 'ETF', stockName: '월말 ETF', paymentDate: '2026-12-02', perShareAmount: 120, quantity: 80, totalAmount: 9_600 },
  } });
  rerender(<AssetDividendChart activeStockAccountIds={activeAccounts} revision={1} />);
  await waitFor(() => expect(screen.queryByText('예상 배당금')).not.toBeInTheDocument());
  expect(screen.getByText('80주')).toBeInTheDocument();
  const chart = JSON.parse(screen.getByTestId('dividend-chart').textContent!);
  expect(chart.datasets[0].data[11]).toBe(9_600);
  expect(chart.datasets[1].data[11]).toBe(0);
});

test('[DIV-001][DIV-002] filters combined month details and sorts by payment date, confirmed status and stock name', async () => {
  jest.mocked(getAllStockHoldings).mockResolvedValue([{ assetId: 'stock-account', stockCode: 'ETF', holdingType: 'stock', quantity: 2 }] as never);
  const confirmed = { stockCode: 'ETF', paymentDate: '2026-09-20', perShareAmount: 10, quantity: 2, totalAmount: 20 };
  const monthlyData = Array(12).fill(0);
  monthlyData[8] = 500;
  jest.mocked(getDividendSnapshot).mockResolvedValue({
    monthlyData,
    events: {
      second: { ...confirmed, stockName: '나 확정' },
      first: { ...confirmed, stockName: '가 확정' },
      earlier: { ...confirmed, stockName: '이전 지급', paymentDate: '2026-09-19' },
      otherMonth: { ...confirmed, stockName: '다른 달 확정', paymentDate: '2026-10-20' },
      otherYear: { ...confirmed, stockName: '다른 해 확정', paymentDate: '2025-09-20' },
    },
  });
  const estimated = {
    stockCode: 'ETF', status: 'announced', recordDate: '2026-09-10',
    paymentDate: '2026-09-20', perShareAmount: 10, totalAmount: null,
  };
  jest.mocked(getDividendEventsByYear).mockResolvedValue([
    { ...estimated, eventId: 'estimate-b', stockName: '나 예상' },
    { ...estimated, eventId: 'estimate-a', stockName: '가 예상' },
    { ...estimated, eventId: 'latest', stockName: '최근 지급', paymentDate: '2026-09-21' },
    { ...estimated, eventId: 'other-month', stockName: '다른 달 예상', paymentDate: '2026-10-20' },
    { ...estimated, eventId: 'other-year', stockName: '다른 해 예상', paymentDate: '2027-09-20' },
  ] as never);

  render(<AssetDividendChart activeStockAccountIds={activeAccounts} />);
  await screen.findByText('580원');
  act(() => mockDividendOptions.mock.calls.at(-1)![0].onClick({}, [{ index: 8 }]));
  expect(screen.getByText('9월 배당금')).toBeInTheDocument();
  expect(screen.getAllByText(/^(최근 지급|가 확정|나 확정|가 예상|나 예상|이전 지급)$/).map(element => element.textContent))
    .toEqual(['최근 지급', '가 확정', '나 확정', '가 예상', '나 예상', '이전 지급']);
  expect(screen.getByText('120원')).toBeInTheDocument();
  expect(screen.queryByText(/다른 (달|해) (확정|예상)/)).not.toBeInTheDocument();
});

test('[DIV-001] hides zero eligible quantities but retains historical dividends after sale and positive fractional quantities', async () => {
  jest.mocked(getAllStockHoldings).mockResolvedValue([]);
  jest.mocked(getDividendEventsByYear).mockResolvedValue([]);
  const base = { stockCode: 'ETF', paymentDate: '2026-09-20', perShareAmount: 10 };
  const monthlyData = Array(12).fill(0);
  monthlyData[8] = 30;
  const snapshot = {
    monthlyData,
    events: {
      zero: { ...base, stockName: '기준 수량 없음', quantity: 0, totalAmount: 0 },
      sold: { ...base, stockName: '현재 전량 매도', quantity: 3, totalAmount: 30 },
      fractional: { ...base, stockName: '소수 수량 배당', quantity: 0.01, totalAmount: 0 },
    },
  };
  jest.mocked(getDividendSnapshot).mockResolvedValue(snapshot);

  render(<AssetDividendChart activeStockAccountIds={activeAccounts} />);
  await screen.findByText('30원');
  act(() => mockDividendOptions.mock.calls.at(-1)![0].onClick({}, [{ index: 8 }]));

  expect(screen.queryByText('기준 수량 없음')).not.toBeInTheDocument();
  expect(screen.getByText('현재 전량 매도')).toBeInTheDocument();
  expect(screen.getByText('3주')).toBeInTheDocument();
  expect(screen.getByText('소수 수량 배당')).toBeInTheDocument();
  expect(screen.getByText('0.01주')).toBeInTheDocument();
  expect(screen.getAllByText('30원')).toHaveLength(3);
  expect(JSON.parse(screen.getByTestId('dividend-chart').textContent!).datasets[0].data).toEqual(monthlyData);
  expect(snapshot.events.zero.quantity).toBe(0);
});
