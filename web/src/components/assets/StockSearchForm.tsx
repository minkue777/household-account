'use client';

import { formatNumericDraft } from '@/lib/utils/decimalInput';
import { CircleCheck, Layers, Loader2, Plus, Search, WalletMinimal } from 'lucide-react';
import { AssetEntry } from './AssetFormFields';
import { formatStockPrice } from './assetDisplay';
import { useRef, useState } from 'react';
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
    accent: 'text-emerald-700',
    selectedCard: 'border-emerald-600',
    focus: 'focus:ring-emerald-600',
    button: 'winter-dialog-primary',
  },
  amber: {
    accent: 'text-amber-700',
    selectedCard: 'border-amber-600',
    focus: 'focus:ring-amber-500',
    button: 'bg-amber-700 enabled:hover:bg-amber-800',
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
          className="flex min-h-11 w-full items-center justify-between gap-3 px-3 py-2.5 text-left hover:bg-slate-50"
        >
          <span className="min-w-0 break-keep text-[15px] font-medium text-slate-800 [overflow-wrap:anywhere]">{stock.name}</span>
          <span className="max-w-[42%] text-right text-xs text-slate-500 [overflow-wrap:anywhere]">{getDisplayCode(stock)}</span>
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

  const searchInput = useRef<HTMLInputElement>(null);
  const priceInfo = currentPriceInfo || null;
  const themeStyle = THEME_STYLES[theme];
  const isFund = selectedStock?.instrumentType === 'fund';
  const averagePriceLabel = isFund ? '평균 매입 기준가' : '평균 매입가';
  const usdPriceLabel = formatUsdPrice(priceInfo?.sourcePrice);

  function changeSelection() {
    // 현재 종목명을 검색어로 다시 열어 바로 고쳐 쓸 수 있게 합니다.
    setSearchQuery(searchQuery);
    requestAnimationFrame(() => {
      searchInput.current?.focus();
      searchInput.current?.select();
    });
  }

  return (
    <div data-pwa-draft-value={selectedStock?.code ?? ''}>
      <div className="relative" hidden={!!selectedStock}>
        <Search aria-hidden className="pointer-events-none absolute left-3.5 top-3.5 h-4 w-4 text-slate-500" />
        <input
          ref={searchInput}
          type="text"
          aria-label={searchLabel}
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder={searchPlaceholder}
          className={`h-11 w-full rounded-xl border border-slate-200 bg-white pl-10 pr-9 text-base placeholder:text-slate-500 focus:outline-none focus:ring-2 ${themeStyle.focus}`}
        />
        {isSearching && (
          <Loader2 className={`absolute right-3 top-3.5 h-4 w-4 animate-spin ${themeStyle.accent}`} />
        )}

        {searchResults.length > 0 && !selectedStock && (
          <StockSearchResults key={searchQuery} results={searchResults} onSelect={selectStock} />
        )}
      </div>

      {selectedStock && (
        <>
          <div className={`flex items-center gap-2 rounded-xl border bg-white py-3 pl-3 pr-1 ${themeStyle.selectedCard}`}>
            <CircleCheck aria-hidden className={`h-[18px] w-[18px] shrink-0 ${themeStyle.accent}`} />
            <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-2 gap-y-1 break-keep [overflow-wrap:anywhere]">
              <div className="min-w-0">
                <p className="text-[15px] font-semibold leading-5 text-slate-900">{selectedStock.name}</p>
                <p className="mt-0.5 text-xs text-slate-500">{getDisplayCode(selectedStock)}</p>
              </div>
              {isLoadingPrice ? (
                <Loader2 className={`h-4 w-4 animate-spin ${themeStyle.accent}`} />
              ) : currentPrice != null ? (
                <div className="min-w-0 text-right tabular-nums">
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
            <button
              type="button"
              aria-label={`${selectedStock.name} 변경`}
              className={`min-h-11 min-w-11 shrink-0 rounded-lg text-[13px] font-semibold hover:bg-slate-50 ${themeStyle.accent}`}
              onClick={changeSelection}
            >
              변경
            </button>
          </div>

          <div className="holding-fields">
            <AssetEntry icon={Layers} label={isFund ? '보유 좌수' : '보유 수량'} unit={isFund ? '좌' : '주'}>
              <input
                type="text"
                inputMode={isFund ? 'decimal' : 'numeric'}
                aria-label={isFund ? '보유 좌수' : '보유 수량'}
                value={formatNumericDraft(quantity)}
                onChange={(e) => setQuantityInput(e.target.value)}
                placeholder="0"
                className="asset-balance text-right"
              />
            </AssetEntry>
            <AssetEntry icon={WalletMinimal} label={averagePriceLabel} unit="원" optional>
              <input
                type="text"
                inputMode={isFund ? 'decimal' : 'numeric'}
                aria-label={selectedStock.market === 'US' ? '평균 매입가 (원 기준, 선택)' : `${averagePriceLabel} (선택)`}
                value={formatNumericDraft(avgPrice)}
                onChange={(e) => setAvgPriceInput(e.target.value)}
                placeholder="0"
                className="asset-balance text-right"
              />
            </AssetEntry>
          </div>

          <button
            type="button"
            onClick={onAdd}
            disabled={!selectedStock || !quantity || !Number.isFinite(Number(quantity)) || !Number.isFinite(Number(avgPrice)) || isAddingHolding}
            className={`mt-3 flex min-h-11 w-full items-center justify-center gap-1 rounded-xl font-semibold text-white disabled:bg-slate-100 disabled:text-slate-500 ${themeStyle.button}`}
          >
            {!isAddingHolding && <Plus aria-hidden className="h-4 w-4" />}
            {isAddingHolding ? '추가 중...' : addButtonLabel}
          </button>
        </>
      )}
    </div>
  );
}
