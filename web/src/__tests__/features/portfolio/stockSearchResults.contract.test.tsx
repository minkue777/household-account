import { useState } from 'react';
import userEvent from '@testing-library/user-event';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import HoldingSearchForm, { type StockSearchState } from '@/components/assets/HoldingSearchForm';
import AssetAddModal from '@/components/assets/AssetAddModal';
import { addStockHolding } from '@/lib/assetService';
import { useStockHoldingManager } from '@/lib/utils/useStockHoldingManager';
import type { StockSearchResult } from '@/types/asset';

jest.mock('@/lib/assetService', () => ({
  addAsset: jest.fn().mockResolvedValue('account'),
  addStockHolding: jest.fn().mockResolvedValue('holding'),
}));
jest.mock('@/features/portfolio/application/portfolioQueries', () => ({
  portfolioQueries: {
    searchStocks: jest.fn().mockResolvedValue([
      { market: 'KOFIA_FUND', instrumentType: 'fund', code: 'FUND:K1', name: '펀드' },
      { market: 'KRX', instrumentType: 'stock', code: '000001', name: '주식' },
    ]),
    getStockQuote: jest.fn().mockResolvedValue({ price: 1000 }),
  },
}));

const results: StockSearchResult[] = Array.from({ length: 65 }, (_, index) => ({
  market: 'KRX', instrumentType: 'etf', code: String(100000 + index), name: `검색 ETF ${index}`,
}));
function state(overrides: Partial<StockSearchState> = {}): StockSearchState {
  return {
    searchQuery: '검색', setSearchQuery: jest.fn(), searchResults: results,
    isSearching: false, selectedStock: null, selectStock: jest.fn(),
    quantity: '', setQuantityInput: jest.fn(), avgPrice: '', setAvgPriceInput: jest.fn(),
    currentPrice: null, isLoadingPrice: false, isAddingHolding: false, ...overrides,
  };
}

describe('[MARKET-003][T-MARKET-005] 모든 검색 결과에 접근', () => {
  test.each(['신규 계좌', '기존 계좌'])('%s에서 펀드를 주식으로 변경하면 좌수와 기준가를 새 종목에 사용하지 않는다', async mode => {
    jest.clearAllMocks();
    function ExistingAccount() {
      const manager = useStockHoldingManager({ isOpen: true, asset: {
        id: 'account', aggregateVersion: 1, householdId: 'house-1', type: 'stock', name: '계좌',
        currentBalance: 0, currency: 'KRW', isActive: true, order: 0, createdAt: new Date(), updatedAt: new Date(),
      } });
      return <HoldingSearchForm state={manager} onAdd={manager.addHolding} />;
    }
    if (mode === '신규 계좌') {
      render(<AssetAddModal isOpen defaultType="stock" onClose={jest.fn()}
        ownerOptions={[{ key: 'household', label: '가구', ownerRef: { kind: 'household' } }]} />);
      fireEvent.change(screen.getByLabelText('계좌명'), { target: { value: '계좌' } });
    } else render(<ExistingAccount />);
    const click = async (name: string) => act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
    await act(async () => { fireEvent.change(screen.getByLabelText('종목 검색'), { target: { value: '펀드' } }); });
    await click('펀드 FUND:K1');
    fireEvent.change(screen.getByLabelText('보유 좌수'), { target: { value: '1.25' } });
    fireEvent.change(screen.getByLabelText('평균 매입 기준가 (선택)'), { target: { value: '300.50' } });
    await click('펀드 변경');
    await click('주식 000001');
    expect(screen.getByLabelText('보유 수량')).toHaveValue('');
    expect(screen.getByLabelText('평균 매입가 (선택)')).toHaveValue('');
    expect(screen.getByRole('button', { name: '종목 추가' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('보유 수량'), { target: { value: '3' } });
    await click('종목 추가');
    if (mode === '신규 계좌') await click('추가');
    expect(addStockHolding).toHaveBeenCalledTimes(1);
    expect(jest.mocked(addStockHolding).mock.calls[0][0]).toMatchObject({ stockCode: '000001', quantity: 3, avgPrice: undefined });
  });

  test('시세 조회 도중에는 종목을 추가하지 않고 실패가 확정되면 평단 기준 등록을 허용한다', () => {
    const onAdd = jest.fn();
    const selected = state({ selectedStock: results[0], searchResults: [], quantity: '2', isLoadingPrice: true });
    const view = render(<HoldingSearchForm state={selected} onAdd={onAdd} />);
    const add = screen.getByRole('button', { name: '종목 추가' });
    expect(screen.queryByText('현재가')).not.toBeInTheDocument();
    expect(add).toBeDisabled();
    fireEvent.click(add);
    expect(onAdd).not.toHaveBeenCalled();
    view.rerender(<HoldingSearchForm state={{ ...selected, isLoadingPrice: false }} onAdd={onAdd} />);
    expect(screen.getByText(/시세 조회 실패/)).toBeVisible();
    expect(screen.queryByText('현재가')).not.toBeInTheDocument();
    expect(add).toBeEnabled();
  });

  test('미국 주식의 원화 시세만 원 단위로 반올림하고 달러와 펀드 기준가는 보존한다', () => {
    const us = state({ selectedStock: { name: '미국 종목', code: 'US:AAA', market: 'US' },
      searchResults: [], currentPrice: 12345.6789, currentPriceInfo: { code: 'US:AAA', name: '미국 종목',
        currency: 'KRW', sourceCurrency: 'USD', sourcePrice: 9.23, price: 12345.6789, previousClose: 12300, change: 45.6789, changePercent: 0.37 } });
    const view = render(<HoldingSearchForm state={us} onAdd={jest.fn()} />);
    const selected = screen.getByRole('button', { name: '미국 종목 변경' });
    expect(selected).not.toHaveTextContent('변경');
    expect(selected).toHaveAccessibleDescription(/미국 · AAA.*현재가.*12,346원.*\$9\.23/);
    expect(within(selected).getByText('미국 · AAA')).toBeVisible();
    expect(within(selected).getByText('현재가')).toBeVisible();
    expect(within(selected).getByText('12,346원')).toBeVisible();
    expect(within(selected).getByText('$9.23')).toBeVisible();
    const fund = state({ selectedStock: { name: '펀드', code: 'FUND:123', market: 'KOFIA_FUND', instrumentType: 'fund' },
      searchResults: [], currentPrice: 1234.5678 });
    view.rerender(<HoldingSearchForm state={fund} onAdd={jest.fn()} />);
    const fundCard = within(screen.getByRole('button', { name: '펀드 변경' }));
    expect(fundCard.getByText('기준가')).toBeVisible();
    expect(fundCard.getByText('1,234.5678원')).toBeVisible();
  });

  test('스크롤과 더 보기로 마지막 묶음까지 확장하고 마지막 종목을 선택한다', () => {
    const selectStock = jest.fn();
    render(<HoldingSearchForm state={state({ selectStock })} onAdd={jest.fn()} />);
    const region = screen.getByRole('region', { name: '종목 검색 결과' });
    const stocks = () => within(region).getAllByRole('button', { name: /^검색 ETF/ });
    expect(stocks()).toHaveLength(30);
    Object.defineProperties(region, {
      clientHeight: { value: 192 }, scrollHeight: { value: 1500 }, scrollTop: { value: 1300, writable: true },
    });
    fireEvent.scroll(region);
    expect(stocks()).toHaveLength(60);
    fireEvent.click(within(region).getByRole('button', { name: '더 보기' }));
    expect(stocks()).toHaveLength(65);
    expect(within(region).queryByRole('button', { name: '더 보기' })).not.toBeInTheDocument();
    fireEvent.click(within(region).getByRole('button', { name: '검색 ETF 64 100064' }));
    expect(selectStock).toHaveBeenCalledWith(results[64]);
  });

  test('검색어 변경은 목록 DOM과 스크롤·표시 범위를 초기화한다', () => {
    const { rerender } = render(<HoldingSearchForm state={state()} onAdd={jest.fn()} />);
    const before = screen.getByRole('region', { name: '종목 검색 결과' });
    fireEvent.click(within(before).getByRole('button', { name: '더 보기' }));
    before.scrollTop = 500;
    rerender(<HoldingSearchForm state={state({ searchQuery: 'ETF' })} onAdd={jest.fn()} />);
    const after = screen.getByRole('region', { name: '종목 검색 결과' });
    expect(after).not.toBe(before);
    expect(after.scrollTop).toBe(0);
    expect(within(after).getAllByRole('button', { name: /^검색 ETF/ })).toHaveLength(30);
  });
});


test('펀드 검색 후 좌수와 기준가를 입력하는 동안 소수점과 마지막 0을 보존한다', async () => {
  const onAdd = jest.fn();
  function Form() {
    const [quantity, setQuantity] = useState('');
    const [avgPrice, setAvgPrice] = useState('');
    return <HoldingSearchForm state={state({
      selectedStock: { market: 'KOFIA_FUND', instrumentType: 'fund', code: 'FUND:K1', name: '펀드' },
      quantity, setQuantityInput: setQuantity,
      avgPrice, setAvgPriceInput: setAvgPrice,
    })} onAdd={() => onAdd(Number(quantity), Number(avgPrice))} />;
  }
  const user = userEvent.setup();
  render(<Form />);
  const [quantity, price] = screen.getAllByPlaceholderText('0');
  await user.type(quantity, '1.20');
  expect(quantity).toHaveValue('1.20');
  await user.type(price, '1234.05');
  expect(price).toHaveValue('1,234.05');
  fireEvent.change(quantity, { target: { value: '1.2.3' } });
  fireEvent.change(price, { target: { value: '-1e4' } });
  expect(quantity).toHaveValue('1.20');
  expect(price).toHaveValue('1,234.05');
  await user.click(screen.getByRole('button', { name: '종목 추가' }));
  expect(onAdd).toHaveBeenCalledWith(1.2, 1234.05);
});
