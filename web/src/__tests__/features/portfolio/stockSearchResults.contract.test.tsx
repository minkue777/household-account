import { useState } from 'react';
import userEvent from '@testing-library/user-event';
import { sanitizeDecimalInput } from '@/lib/utils/decimalInput';
import { fireEvent, render, screen, within } from '@testing-library/react';
import HoldingSearchForm, { type StockSearchState } from '@/components/assets/HoldingSearchForm';
import type { StockSearchResult } from '@/types/asset';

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
  test('미국 주식의 원화 시세만 원 단위로 반올림하고 달러와 펀드 기준가는 보존한다', () => {
    const us = state({ selectedStock: { name: '미국 종목', code: 'US:AAA', market: 'US' },
      searchResults: [], currentPrice: 12345.6789, currentPriceInfo: { code: 'US:AAA', name: '미국 종목',
        currency: 'KRW', sourceCurrency: 'USD', sourcePrice: 9.23, price: 12345.6789, previousClose: 12300, change: 45.6789, changePercent: 0.37 } });
    const view = render(<HoldingSearchForm state={us} onAdd={jest.fn()} />);
    expect(screen.getByText('12,346원')).toBeVisible();
    expect(screen.getByText('$9.23')).toBeVisible();
    const fund = state({ selectedStock: { name: '펀드', code: 'FUND:123', market: 'KOFIA_FUND', instrumentType: 'fund' },
      searchResults: [], currentPrice: 1234.5678 });
    view.rerender(<HoldingSearchForm state={fund} onAdd={jest.fn()} />);
    expect(screen.getByText('기준가 1,234.5678원')).toBeVisible();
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
      quantity, setQuantityInput: raw => setQuantity(sanitizeDecimalInput(raw)),
      avgPrice, setAvgPriceInput: raw => setAvgPrice(sanitizeDecimalInput(raw)),
    })} onAdd={() => onAdd(Number(quantity), Number(avgPrice))} />;
  }
  const user = userEvent.setup();
  render(<Form />);
  const [quantity, price] = screen.getAllByPlaceholderText('0');
  await user.type(quantity, '1.20');
  expect(quantity).toHaveValue('1.20');
  await user.type(price, '1234.05');
  expect(price).toHaveValue('1,234.05');
  await user.click(screen.getByRole('button', { name: '종목 추가' }));
  expect(onAdd).toHaveBeenCalledWith(1.2, 1234.05);
});
