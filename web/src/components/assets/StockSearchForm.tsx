'use client';

import { formatNumericDraft } from '@/lib/utils/decimalInput';
import { Loader2, Search } from 'lucide-react';
import { formatStockPrice } from './assetDisplay';
import { useState } from 'react';
import type { StockPriceInfo, StockSearchResult } from '@/types/asset';

export interface StockSearchState {
  searchQuery: string;
  setSearchQuery: (value: string) => void;
  searchResults: StockSearchResult[];
  isSearching: boolean;
  selectedStock: StockSearchResult | null;
  selectStock: (stock: StockSearchResult) => void;
  quantity: string;
  setQuantityInput: (value: string) => void;
  avgPrice: string;
  setAvgPriceInput: (value: string) => void;
  currentPrice: number | null;
  currentPriceInfo?: StockPriceInfo | null;
  isLoadingPrice: boolean;
  isAddingHolding: boolean;
}

interface StockSearchFormProps {
  state: StockSearchState;
  onAdd: () => void;
  theme?: 'emerald' | 'amber';
  searchLabel?: string;
  searchPlaceholder?: string;
  addButtonLabel?: string;
}

const THEME_STYLES = {
  emerald: {
    wrapper: 'border-b border-slate-200 bg-white',
    loader: 'text-emerald-700',
    selectedCard: 'border-emerald-100',
    focus: 'focus:ring-emerald-600',
    button: 'bg-emerald-800 hover:bg-emerald-900',
  },
  amber: {
    wrapper: 'border-b border-amber-200 bg-amber-100',
    loader: 'text-amber-500',
    selectedCard: 'border-amber-200',
    focus: 'focus:ring-amber-500',
    button: 'bg-amber-500 hover:bg-amber-600',
  },
} as const;

function getDisplayCode(stock: Pick<StockSearchResult, 'code' | 'market'>) {
  if (stock.code === 'FUND:K55301EW0012') {
    return '펀드 · EW001';
  }

  if (stock.market === 'US' && stock.code.startsWith('US:')) {
    return `미국 · ${stock.code.replace(/^US:/, '')}`;
  }

  return stock.code;
}

function formatUsdPrice(price?: number) {
  if (typeof price !== 'number' || !Number.isFinite(price)) {
    return null;
  }

  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    maximumFractionDigits: 2,
  }).format(price);
}

const SEARCH_RESULT_BATCH_SIZE = 30;

function StockSearchResults({ results, onSelect }: {
  results: StockSearchResult[];
  onSelect: (stock: StockSearchResult) => void;
}) {
  const [visibleCount, setVisibleCount] = useState(SEARCH_RESULT_BATCH_SIZE);
  const showMore = () => setVisibleCount((count) => Math.min(results.length, count + SEARCH_RESULT_BATCH_SIZE));

  return (
    <div
      role="region"
      aria-label="종목 검색 결과"
      className="mt-1 max-h-48 w-full overflow-y-auto overscroll-contain rounded-lg border border-slate-200 bg-white"
      onScroll={(event) => {
        const { scrollTop, clientHeight, scrollHeight } = event.currentTarget;
        if (scrollHeight - scrollTop - clientHeight <= 64) showMore();
      }}
    >
      {results.slice(0, visibleCount).map((stock) => (
        <button
          key={`${stock.market}-${stock.code}`}
          type="button"
          onClick={() => onSelect(stock)}
          className="flex w-full items-center justify-between px-4 py-2.5 text-left hover:bg-slate-50"
        >
          <span className="font-medium text-slate-800">{stock.name}</span>
          <span className="text-xs text-slate-500">{getDisplayCode(stock)}</span>
        </button>
      ))}
      {visibleCount < results.length && (
        <button type="button" onClick={showMore} className="w-full px-4 py-2.5 text-sm text-emerald-800 hover:bg-slate-50">
          더 보기
        </button>
      )}
    </div>
  );
}

export default function StockSearchForm({
  state,
  onAdd,
  theme = 'emerald',
  searchLabel = '종목 검색',
  searchPlaceholder = '종목명 입력',
  addButtonLabel = '종목 추가',
}: StockSearchFormProps) {
  const {
    searchQuery,
    setSearchQuery,
    searchResults,
    isSearching,
    selectedStock,
    selectStock,
    quantity,
    setQuantityInput,
    avgPrice,
    setAvgPriceInput,
    currentPrice,
    currentPriceInfo,
    isLoadingPrice,
    isAddingHolding,
  } = state;

  const priceInfo = currentPriceInfo || null;
  const themeStyle = THEME_STYLES[theme];
  const isFund = selectedStock?.instrumentType === 'fund';
  const averagePriceLabel =
    isFund
      ? '평균 매입 기준가 (선택)'
      : selectedStock?.market === 'US'
        ? '평균 매입가 (원 기준, 선택)'
        : '평균 매입가 (선택)';
  const usdPriceLabel = formatUsdPrice(priceInfo?.sourcePrice);

  return (
    <div className={`${themeStyle.wrapper} px-4 py-3`}>
      <div className="space-y-3">
        <div className="relative">
          <Search aria-hidden className="pointer-events-none absolute left-3.5 top-3.5 h-4 w-4 text-slate-500" />
          <input
            type="text"
            aria-label={searchLabel}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={searchPlaceholder}
            className={`h-11 w-full rounded-xl border border-slate-200 bg-white pl-10 pr-9 text-base placeholder:text-slate-500 focus:outline-none focus:ring-2 ${themeStyle.focus}`}
          />
          {isSearching && (
            <Loader2 className={`absolute right-3 top-3.5 h-4 w-4 animate-spin ${themeStyle.loader}`} />
          )}

          {searchResults.length > 0 && !selectedStock && (
            <StockSearchResults key={searchQuery} results={searchResults} onSelect={selectStock} />
          )}
        </div>

        {selectedStock && (
          <>
            <div className={`rounded-lg border bg-white p-3 ${themeStyle.selectedCard}`}>
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="font-medium text-slate-800">{selectedStock.name}</p>
                  <p className="text-xs text-slate-500">{getDisplayCode(selectedStock)}</p>
                </div>
                {isLoadingPrice ? (
                  <Loader2 className={`h-4 w-4 animate-spin ${themeStyle.loader}`} />
                ) : currentPrice != null ? (
                  <div className="shrink-0 text-right tabular-nums">
                    <p className="font-semibold text-slate-900">
                      {isFund ? '기준가 ' : ''}
                      {formatStockPrice(currentPrice, selectedStock.market)}원
                    </p>
                    {isFund && priceInfo?.quoteAsOf ? (
                      <p className="text-xs text-slate-600">{priceInfo.quoteAsOf} 기준</p>
                    ) : null}
                    {usdPriceLabel && (
                      <p className="text-xs text-slate-600">{usdPriceLabel}</p>
                    )}
                  </div>
                ) : null}
              </div>
            </div>

            <div>
              <label className="mb-1 block text-sm font-medium text-slate-700">
                {isFund ? '보유 좌수' : '보유 수량'}
              </label>
              <input
                type="text"
                inputMode={isFund ? 'decimal' : 'numeric'}
                value={formatNumericDraft(quantity)}
                onChange={(e) => setQuantityInput(e.target.value)}
                placeholder="0"
                className={`w-full rounded-lg border border-slate-300 bg-white px-4 py-2 focus:outline-none focus:ring-2 ${themeStyle.focus}`}
              />
            </div>

            <div>
              <label className="mb-1 block text-sm font-medium text-slate-700">
                {averagePriceLabel}
              </label>
              <div className="relative">
                <input
                  type="text"
                  inputMode={isFund ? 'decimal' : 'numeric'}
                  value={formatNumericDraft(avgPrice)}
                  onChange={(e) => setAvgPriceInput(e.target.value)}
                  placeholder="0"
                  className={`w-full rounded-lg border border-slate-300 bg-white px-4 py-2 pr-8 focus:outline-none focus:ring-2 ${themeStyle.focus}`}
                />
                <span className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400">원</span>
              </div>
            </div>

            <button
              type="button"
              onClick={onAdd}
              disabled={!selectedStock || !quantity || !Number.isFinite(Number(quantity)) || !Number.isFinite(Number(avgPrice)) || isAddingHolding}
              className={`w-full rounded-lg py-2.5 font-medium text-white transition-colors disabled:bg-slate-300 ${themeStyle.button}`}
            >
              {isAddingHolding ? '추가 중...' : addButtonLabel}
            </button>
          </>
        )}
      </div>
    </div>
  );
}
