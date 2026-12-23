import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import StockHoldingList from '@/components/assets/StockHoldingList';
import CryptoHoldingList from '@/components/assets/CryptoHoldingList';
import { deleteStockHolding, updateStockHolding } from '@/lib/assetService';
import { portfolioQueries } from '@/features/portfolio/application/portfolioQueries';
import { clearClientSessionScope } from '@/composition/clientSessionScope';
import type { StockHolding } from '@/types/asset';

jest.mock('@/lib/assetService', () => ({
  deleteStockHolding: jest.fn(),
  updateStockHolding: jest.fn(),
}));

jest.mock('@/features/portfolio/application/portfolioQueries', () => ({
  portfolioQueries: {
    getDividendProjection: jest.fn(),
    getDividendProjections: jest.fn(),
  },
}));

const mockedUpdateStockHolding = updateStockHolding as jest.MockedFunction<
  typeof updateStockHolding
>;
const mockedDeleteStockHolding = deleteStockHolding as jest.MockedFunction<
  typeof deleteStockHolding
>;
const mockedGetDividendProjection = portfolioQueries.getDividendProjection as jest.MockedFunction<
  typeof portfolioQueries.getDividendProjection
>;
const mockedGetDividendProjections = jest.mocked(portfolioQueries.getDividendProjections);

function projection(code: string, recentDividend = 100) {
  return { code, name: '배당 ETF', recentDividend, paymentDate: '2026-10-02', frequency: 12, dividendYield: 3,
    annualDividendPerShare: 1_200, isEstimated: false as const, paymentEvents: [] };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function legacyCashHolding(): StockHolding {
  return {
    id: 'legacy-cash-1',
    aggregateVersion: 3,
    assetId: 'asset-1',
    householdId: 'house-1',
    holdingType: 'cash',
    stockCode: '',
    stockName: '예수금',
    market: 'UNRESOLVED',
    quantity: 1,
    currentPrice: 1_000_000,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-07-01T00:00:00.000Z'),
  };
}

function stockHolding(): StockHolding {
  return {
    id: 'stock-1',
    aggregateVersion: 2,
    assetId: 'asset-1',
    householdId: 'house-1',
    holdingType: 'stock',
    stockCode: '005930',
    stockName: '삼성전자',
    market: 'KRX',
    quantity: 10,
    avgPrice: 70_000,
    currentPrice: 80_000,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-07-01T00:00:00.000Z'),
  };
}

describe('StockHoldingList 수동 보유 항목 수정 계약', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockedGetDividendProjection.mockReturnValue(new Promise(() => {}));
  });

  test.each([
    ['bond', '테스트생명보험(후)', '보험'],
    ['manual', '연금보험', '보험'],
    ['bond', '보험사 채권', '채권'],
    ['manual', '기타 보유 자산', '수동'],
    ['cash', '계좌 예수금', '예수금'],
  ] as const)('%s로 저장된 %s의 목록과 편집에서 %s 분류를 표시한다', (holdingType, stockName, label) => {
    const holding = { ...legacyCashHolding(), holdingType, stockName };
    render(<StockHoldingList holdings={[holding]} isLoading={false} isRefreshing={false} onRefresh={jest.fn()} assetId="asset-1" />);
    const row = screen.getByRole('button', { expanded: false });
    expect(within(row).getByText(label)).toBeVisible();
    fireEvent.click(row);
    const editor = screen.getByRole('button', { expanded: true });
    expect(within(editor).getByText(label)).toBeVisible();
    expect(editor).toHaveTextContent(/평가금액\s*1,000,000원/);
    expect(screen.getByLabelText('금액')).toHaveValue('1,000,000');
  });

  test('미국 주식 수량만 바꾸면 화면에서 원 단위로 보인 소수 평단은 원본 그대로 저장한다', async () => {
    const stock = { ...stockHolding(), market: 'US' as const, stockCode: 'MSFT', stockName: '미국 종목',
      avgPrice: 12345.6789, currentPrice: 10000 };
    const user = userEvent.setup();
    render(<StockHoldingList holdings={[stock]} isLoading={false} isRefreshing={false} onRefresh={jest.fn()} assetId="asset-1" />);
    const row = screen.getByRole('button', { name: /미국 종목/, expanded: false });
    expect(row).toHaveTextContent('평단 12,346원');
    expect(row).toHaveTextContent('-19.00%');
    expect(row).toHaveTextContent('(-23,457원)');
    await user.click(row);
    expect(screen.getByRole('button', { expanded: true })).toHaveTextContent(/MSFT\s*현재가\s*10,000원/);
    expect(screen.getByLabelText('평단')).toHaveValue('12,346');
    const quantity = screen.getByLabelText('수량');
    await user.clear(quantity);
    await user.type(quantity, '11');
    await user.click(screen.getByRole('button', { name: '저장' }));
    expect(mockedUpdateStockHolding.mock.calls.at(-1)?.[2]).toMatchObject({ quantity: 11, avgPrice: 12345.6789 });
  });

  test.each([
    { quantity: 1.25, shown: '1.25', edited: '2.35', expected: 2.35 },
    { quantity: 1e-8, shown: '0.00000001', edited: undefined, expected: 1e-8 },
  ])('기존 소수 보유량 $shown 주는 목록·편집·저장에서 소수 자릿수를 보존한다', async ({ quantity, shown, edited, expected }) => {
    const stock = { ...stockHolding(), market: 'US' as const, stockCode: 'MSFT', stockName: '미국 종목', quantity };
    const renderList = (row: StockHolding) => <StockHoldingList holdings={[row]} isLoading={false} isRefreshing={false} onRefresh={jest.fn()} assetId="asset-1" />;
    const { rerender } = render(renderList(stock));
    const row = screen.getByRole('button', { name: /미국 종목/ });
    expect(row).toHaveTextContent('수량 ' + shown + '주');
    fireEvent.click(row);
    const input = screen.getByLabelText('수량');
    expect(input).toHaveValue(shown);
    rerender(renderList({ ...stock, quantity: 2, aggregateVersion: stock.aggregateVersion + 1 }));
    expect(screen.getByLabelText('수량')).toHaveValue(shown);
    if (edited) fireEvent.change(input, { target: { value: edited } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '저장' })); });
    expect(mockedUpdateStockHolding.mock.calls[0][2].quantity).toBe(expected);
    expect(mockedUpdateStockHolding.mock.calls[0][3]).toBe(stock.aggregateVersion);
  });

  test('펀드 좌수와 매입 기준가의 소수점을 편집하고 그대로 저장한다', async () => {
    const fund = { ...stockHolding(), instrumentType: 'fund' as const, market: 'KOFIA_FUND' as const, stockCode: 'FUND:123', stockName: '테스트펀드' };
    const user = userEvent.setup();
    render(<StockHoldingList holdings={[fund]} isLoading={false} isRefreshing={false} onRefresh={jest.fn()} assetId="asset-1" />);
    await user.click(screen.getByRole('button', { name: /테스트펀드/ }));
    expect(screen.getByRole('button', { expanded: true })).toHaveTextContent(/기준가\s*80,000원/);
    const quantity = screen.getByLabelText('보유 좌수');
    const avg = screen.getByLabelText('매입 기준가');
    await user.clear(quantity);
    await user.type(quantity, '1.20');
    expect(quantity).toHaveValue('1.20');
    await user.keyboard('{Backspace}');
    expect(quantity).toHaveValue('1.2');
    await user.clear(avg);
    await user.paste('1,200.05');
    expect(avg).toHaveValue('1,200.05');
    await user.click(screen.getByRole('button', { name: '저장' }));
    expect(mockedUpdateStockHolding.mock.calls.at(-1)?.[2]).toMatchObject({ quantity: 1.2, avgPrice: 1200.05 });
  });

  test('[HOLD-005] 코드에 접두사가 없는 펀드와 미국 주식도 국내 배당 조회에서 제외한다', () => {
    const holdings: StockHolding[] = [
      { ...stockHolding(), instrumentType: 'fund', market: 'KOFIA_FUND', stockCode: 'EW001' },
      { ...stockHolding(), id: 'us', market: 'US', stockCode: 'SPY' },
    ];
    render(<StockHoldingList holdings={holdings} isLoading={false} isRefreshing={false} onRefresh={jest.fn()} assetId="asset-1" />);
    expect(mockedGetDividendProjection).not.toHaveBeenCalled();
    expect(screen.queryByText('배당 정보를 불러오는 중입니다.')).not.toBeInTheDocument();
  });

  test('주식과 코인 목록은 정상 0원 시세의 평가액과 100% 손실을 표시한다', () => {
    const stock = { ...stockHolding(), currentPrice: 0 };
    const { unmount } = render(<StockHoldingList holdings={[stock]} isLoading={false} isRefreshing={false} onRefresh={jest.fn()} assetId="asset-1" />);
    expect(screen.getByText(/-100\.00%/)).toBeInTheDocument();
    expect(screen.getByText('0원')).toBeInTheDocument();
    unmount();
    render(<CryptoHoldingList holdings={[{ id: 'coin-1', aggregateVersion: 1, householdId: 'house-1', assetId: 'asset-1', marketCode: 'KRW-BTC', coinName: '비트코인', quantity: 1, avgPrice: 100, currentPrice: 0, createdAt: new Date(), updatedAt: new Date() }]} isLoading={false} isRefreshing={false} onRefresh={jest.fn()} assetId="asset-1" />);
    expect(screen.getByText(/-100\.00%/)).toBeInTheDocument();
    expect(screen.getByText('0원')).toBeInTheDocument();
  });

  test('[T-HOLD-001][HOLD-001] 예수금 금액을 저장하면 전송 불가능한 undefined 없이 즉시 편집 화면을 닫는다', async () => {
    const command = deferred<void>();
    mockedUpdateStockHolding.mockReturnValue(command.promise);
    const user = userEvent.setup();

    render(
      <StockHoldingList
        holdings={[legacyCashHolding()]}
        isLoading={false}
        isRefreshing={false}
        onRefresh={jest.fn()}
        assetId="asset-1"
      />
    );

    await act(async () => {
      await user.click(screen.getByRole('button', { name: /예수금/ }));
    });
    const editor = screen.getByRole('button', { expanded: true });
    expect(editor).toHaveTextContent(/평가금액\s*1,000,000원/);
    expect(editor.textContent?.match(/예수금/g)).toHaveLength(1);
    const amountInput = screen.getByLabelText('금액');
    await act(async () => {
      await user.clear(amountInput);
      await user.type(amountInput, '1500000');
      await user.click(screen.getByRole('button', { name: '저장' }));
    });

    expect(mockedUpdateStockHolding).toHaveBeenCalledWith(
      'legacy-cash-1',
      'asset-1',
      {
        stockName: '예수금',
        quantity: 1,
        currentPrice: 1_500_000,
      },
      3,
      legacyCashHolding()
    );
    expect(screen.queryByLabelText('금액')).not.toBeInTheDocument();

    await act(async () => {
      command.resolve();
      await command.promise;
    });
  });

  test('[T-HOLD-002][HOLD-001] 예수금 삭제는 읽은 버전으로 삭제 명령을 보내고 목록에서 즉시 제거한다', async () => {
    const command = deferred<void>();
    mockedDeleteStockHolding.mockReturnValue(command.promise);
    const user = userEvent.setup();

    render(
      <StockHoldingList
        holdings={[legacyCashHolding()]}
        isLoading={false}
        isRefreshing={false}
        onRefresh={jest.fn()}
        assetId="asset-1"
      />
    );

    await act(async () => {
      await user.click(screen.getByRole('button', { name: /예수금/ }));
    });
    await act(async () => {
      await user.click(screen.getByRole('button', { name: '삭제' }));
    });
    const deleteButtons = screen.getAllByRole('button', { name: '삭제' });
    await act(async () => {
      await user.click(deleteButtons[deleteButtons.length - 1]);
    });

    expect(mockedDeleteStockHolding).toHaveBeenCalledWith(
      'legacy-cash-1',
      'asset-1',
      3,
      legacyCashHolding()
    );
    expect(screen.queryByLabelText('금액')).not.toBeInTheDocument();

    await act(async () => {
      command.resolve();
      await command.promise;
    });
  });

  test('[T-PERF-HOLD-001][HOLD-005] 목록을 먼저 표시하고 클릭 없이 배당을 표시하며 같은 종목은 한 번 조회한다', async () => {
    const dividendQuery =
      deferred<Awaited<ReturnType<typeof portfolioQueries.getDividendProjection>>>();
    const dividendProjection: Awaited<
      ReturnType<typeof portfolioQueries.getDividendProjection>
    > = {
      code: '005930',
      name: '삼성전자',
      recentDividend: 360,
      paymentDate: '2026-05-20',
      frequency: 4,
      dividendYield: 2,
      annualDividendPerShare: 1_440,
      isEstimated: false,
      paymentEvents: [],
    };
    mockedGetDividendProjection.mockReturnValue(dividendQuery.promise);
    const user = userEvent.setup();

    const holdings = [stockHolding(), { ...stockHolding(), id: 'stock-2' }, legacyCashHolding()];
    const props = { holdings, isLoading: false, isRefreshing: false, onRefresh: jest.fn(), assetId: 'asset-1' };
    const { rerender } = render(
      <StockHoldingList
        {...props}
      />
    );

    expect(screen.getAllByRole('button', { name: /삼성전자/ })).toHaveLength(2);
    expect(screen.getAllByText('배당 정보를 불러오는 중입니다.')).toHaveLength(2);
    expect(mockedGetDividendProjection).toHaveBeenCalledTimes(1);
    expect(mockedGetDividendProjection).toHaveBeenCalledWith('005930');

    await act(async () => {
      dividendQuery.resolve(dividendProjection);
      await dividendQuery.promise;
    });
    expect(screen.getAllByText('최근 지급 360원 · 연 4회')).toHaveLength(2);
    expect(screen.getAllByText('최근 지급일: 2026-05-20')).toHaveLength(2);
    expect(screen.getAllByText('배당수익률 2.00%')).toHaveLength(2);
    expect(screen.queryByLabelText('수량')).not.toBeInTheDocument();

    // 시세 snapshot/배열 순서와 편집 상태 변경은 같은 종목을 재조회하지 않습니다.
    rerender(<StockHoldingList {...props} holdings={[...holdings].reverse().map(h => ({ ...h, currentPrice: 90_000 }))} />);
    await act(async () => { await user.click(screen.getAllByRole('button', { name: /삼성전자/ })[0]); });
    expect(screen.getByLabelText('종목명')).toHaveValue('삼성전자');
    await user.click(screen.getByRole('button', { name: /삼성전자/, expanded: true }));
    expect(screen.queryByLabelText('종목명')).not.toBeInTheDocument();
    expect(mockedGetDividendProjection).toHaveBeenCalledTimes(1);
    expect(screen.getAllByText('최근 지급 360원 · 연 4회')).toHaveLength(2);
  });

  test('[HOLD-005] 늦게 들어온 보유 목록도 자동 조회하며 실패한 종목이 다른 배당 표시를 막지 않는다', async () => {
    mockedGetDividendProjections.mockResolvedValue([projection('069500')]);
    const props = { isLoading: true, isRefreshing: false, onRefresh: jest.fn(), assetId: 'asset-1' };
    const { rerender } = render(<StockHoldingList {...props} holdings={[]} />);
    expect(mockedGetDividendProjection).not.toHaveBeenCalled();
    expect(mockedGetDividendProjections).not.toHaveBeenCalled();
    const holdings = [stockHolding(), { ...stockHolding(), id: 'etf', stockCode: '069500', stockName: '배당 ETF' }, legacyCashHolding(), { ...stockHolding(), id: 'manual', holdingType: 'manual' as const }, { ...stockHolding(), id: 'invalid', stockCode: '' }];
    await act(async () => { rerender(<StockHoldingList {...props} isLoading={false} holdings={holdings} />); });
    expect(mockedGetDividendProjection).not.toHaveBeenCalled();
    expect(mockedGetDividendProjections).toHaveBeenCalledTimes(1);
    expect(mockedGetDividendProjections).toHaveBeenCalledWith(['005930', '069500']);
    expect(screen.getByText('배당 정보를 불러오지 못했습니다.')).toBeInTheDocument();
    expect(within(screen.getByRole('button', { name: /배당 ETF/ })).getByText('최근 지급 100원 · 연 12회')).toBeInTheDocument();
    expect(screen.queryByText('배당 정보를 불러오는 중입니다.')).not.toBeInTheDocument();
  });

  test('[HOLD-005] 중복 코드를 합치고 응답 순서와 무관하게 연결하며 가격·수량 변경 시 다시 읽지 않는다', async () => {
    mockedGetDividendProjections.mockResolvedValue([projection('069500', 200), projection('005930', 70)]);
    const holdings = [stockHolding(), { ...stockHolding(), id: 'other', stockCode: '069500', stockName: 'ETF' },
      { ...stockHolding(), id: 'repeat', stockCode: ' 069500 ', stockName: '다른 보유분' }];
    const props = { holdings, isLoading: false, isRefreshing: false, onRefresh: jest.fn(), assetId: 'asset-1' };
    const { rerender } = render(<StockHoldingList {...props} />);
    expect(await screen.findByText('최근 지급 70원 · 연 12회')).toBeInTheDocument();
    expect(screen.getAllByText('최근 지급 200원 · 연 12회')).toHaveLength(2);
    rerender(<StockHoldingList {...props} holdings={holdings.map(h => ({ ...h, quantity: 3, currentPrice: 90_000 }))} />);
    expect(mockedGetDividendProjections).toHaveBeenCalledTimes(1);
    expect(mockedGetDividendProjections).toHaveBeenCalledWith(['005930', '069500']);
    expect(mockedGetDividendProjection).not.toHaveBeenCalled();
  });

  test('[HOLD-005] 5종목씩 순차 요청하고 실패한 묶음만 오류를 표시한다', async () => {
    const errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const first = deferred<Awaited<ReturnType<typeof portfolioQueries.getDividendProjections>>>();
      mockedGetDividendProjections.mockReturnValueOnce(first.promise).mockRejectedValueOnce(new Error('network unavailable'));
      mockedGetDividendProjection.mockResolvedValue(projection('100010', 230));
      const holdings = Array.from({ length: 11 }, (_, i) => ({ ...stockHolding(), id: String(i), stockCode: String(100000 + i) }));
      [holdings[0], holdings[9]] = [holdings[9], holdings[0]];
      render(<StockHoldingList holdings={holdings} isLoading={false} isRefreshing={false} onRefresh={jest.fn()} assetId="asset-1" />);
      expect(mockedGetDividendProjections).toHaveBeenCalledTimes(1);
      expect(mockedGetDividendProjection).not.toHaveBeenCalled();
      expect(mockedGetDividendProjections).toHaveBeenCalledWith(holdings.slice(0, 5).map(h => h.stockCode));
      await act(async () => first.resolve(holdings.slice(0, 5).map(h => projection(h.stockCode))));
      expect(mockedGetDividendProjections).toHaveBeenCalledTimes(2);
      expect(screen.getAllByText('최근 지급 100원 · 연 12회')).toHaveLength(5);
      expect(screen.getAllByText('배당 정보를 불러오지 못했습니다.')).toHaveLength(5);
      expect(screen.getByText('최근 지급 230원 · 연 12회')).toBeInTheDocument();
    } finally {
      errorLog.mockRestore();
    }
  });

  test('[HOLD-005] 세션이 종료되면 이전 묶음 응답을 표시하거나 다음 묶음을 조회하지 않는다', async () => {
    const first = deferred<Awaited<ReturnType<typeof portfolioQueries.getDividendProjections>>>();
    mockedGetDividendProjections.mockReturnValue(first.promise);
    const holdings = Array.from({ length: 6 }, (_, i) => ({ ...stockHolding(), id: String(i), stockCode: String(100000 + i) }));
    render(<StockHoldingList holdings={holdings} isLoading={false} isRefreshing={false} onRefresh={jest.fn()} assetId="asset-1" />);
    clearClientSessionScope();
    await act(async () => first.resolve(holdings.slice(0, 5).map(h => projection(h.stockCode))));
    expect(screen.queryByText('최근 지급 100원 · 연 12회')).not.toBeInTheDocument();
    expect(mockedGetDividendProjection).not.toHaveBeenCalled();
  });

  test('[HOLD-005] 계좌 전환 시 이전 응답은 버리고 재진입하면 최근 배당을 다시 조회한다', async () => {
    const oldQuery = deferred<Awaited<ReturnType<typeof portfolioQueries.getDividendProjection>>>();
    const projection: Awaited<ReturnType<typeof portfolioQueries.getDividendProjection>> = { code: '005930', name: '삼성전자', recentDividend: 360, paymentDate: '2026-05-20', frequency: 4, dividendYield: 2, annualDividendPerShare: 1_440, isEstimated: false, paymentEvents: [] };
    mockedGetDividendProjection.mockReturnValueOnce(oldQuery.promise).mockResolvedValue({ ...projection, recentDividend: 400, paymentDate: '2026-08-20' });
    const props = { holdings: [stockHolding()], isLoading: false, isRefreshing: false, onRefresh: jest.fn(), assetId: 'asset-1' };
    const { rerender, unmount } = render(<StockHoldingList {...props} />);
    await act(async () => { rerender(<StockHoldingList {...props} assetId="asset-2" />); });
    expect(screen.getByText('최근 지급 400원 · 연 4회')).toBeInTheDocument();
    await act(async () => { oldQuery.resolve(projection); await oldQuery.promise; });
    expect(screen.queryByText('최근 지급 360원 · 연 4회')).not.toBeInTheDocument();
    unmount();
    mockedGetDividendProjection.mockResolvedValue({ ...projection, recentDividend: 420 });
    await act(async () => { render(<StockHoldingList {...props} />); });
    expect(screen.getByText('최근 지급 420원 · 연 4회')).toBeInTheDocument();
    expect(mockedGetDividendProjection).toHaveBeenCalledTimes(3);
  });

  test.each([0, 0.64])('[MARKET-001] 가구 배당 이력이 없어도 공급자가 제공한 배당수익률 %s를 표시한다', async dividendYield => {
    mockedGetDividendProjection.mockResolvedValue({ code: '005930', name: '삼성전자', recentDividend: null, paymentDate: null, frequency: null, dividendYield, annualDividendPerShare: null, isEstimated: false, paymentEvents: [] });
    await act(async () => { render(<StockHoldingList holdings={[stockHolding()]} isLoading={false} isRefreshing={false} onRefresh={jest.fn()} assetId="asset-1" />); });
    expect(screen.getByText(`배당수익률 ${dividendYield.toFixed(2)}%`)).toBeInTheDocument();
    expect(screen.queryByText(/최근 지급/)).not.toBeInTheDocument();
    expect(screen.queryByText(/연간 추정/)).not.toBeInTheDocument();
  });
});
