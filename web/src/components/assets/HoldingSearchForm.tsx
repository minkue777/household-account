'use client';

import { changeNumericDraft, formatNumericDraft } from '@/lib/utils/decimalInput';
import { CircleCheck, Layers, Loader2, Plus, Search, WalletMinimal } from 'lucide-react';
import { AssetEntry } from './AssetFormFields';
import FormattedIntegerInput from '@/components/common/FormattedIntegerInput';
import { formatCoinValue, formatStockPrice } from './assetDisplay';
import { useRef, useState } from 'react';
import type { CryptoSearchResult, StockPriceInfo, StockSearchResult } from '@/types/asset';

interface SearchState {
  searchQuery: string;
  setSearchQuery: (value: string, composing?: boolean) => void;
  isSearching: boolean;
  quantity: string;
  setQuantityInput: (value: string) => void;
  avgPrice: string;
  setAvgPriceInput: (value: string) => void;
  currentPrice: number | null;
  isLoadingPrice: boolean;
  isAddingHolding: boolean;
}

export interface StockSearchState extends SearchState {
  searchResults: StockSearchResult[];
  selectedStock: StockSearchResult | null;
  selectStock: (stock: StockSearchResult) => void;
  currentPriceInfo?: StockPriceInfo | null;
}

export interface CryptoSearchState extends SearchState {
  searchResults: CryptoSearchResult[];
  selectedCoin: CryptoSearchResult | null;
  selectCoin: (coin: CryptoSearchResult) => void;
}

interface HoldingSearchFormProps {
  state: StockSearchState | CryptoSearchState;
  onAdd: () => void;
  isGoldEtf?: boolean;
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

function getDisplayCode(stock: StockSearchResult | CryptoSearchResult) {
  if (!('market' in stock)) return stock.code;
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

function SearchResults<T extends StockSearchResult | CryptoSearchResult>({ results, onSelect, label }: {
  results: T[];
  onSelect: (instrument: T) => void;
  label: string;
}) {
  const [visibleCount, setVisibleCount] = useState(SEARCH_RESULT_BATCH_SIZE);
  const showMore = () => setVisibleCount((count) => Math.min(results.length, count + SEARCH_RESULT_BATCH_SIZE));

  return (
    <div
      role="region"
      aria-label={`${label} 검색 결과`}
      className="mt-1 max-h-48 w-full overflow-y-auto overscroll-contain rounded-lg border border-slate-200 bg-white"
      onScroll={(event) => {
        const { scrollTop, clientHeight, scrollHeight } = event.currentTarget;
        if (scrollHeight - scrollTop - clientHeight <= 64) showMore();
      }}
    >
      {results.slice(0, visibleCount).map((item) => (
        <button
          key={'market' in item ? `${item.market}-${item.code}` : item.code}
          type="button"
          onClick={() => onSelect(item)}
          className="flex min-h-11 w-full items-center justify-between gap-3 px-3 py-2.5 text-left hover:bg-slate-50"
        >
          <span className="min-w-0 break-keep text-[15px] font-medium text-slate-800 [overflow-wrap:anywhere]">{item.name}</span>
          <span className="max-w-[42%] text-right text-xs text-slate-500 [overflow-wrap:anywhere]">{getDisplayCode(item)}</span>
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

export default function HoldingSearchForm({
  state,
  onAdd,
  isGoldEtf = false,
}: HoldingSearchFormProps) {
  const {
    searchQuery,
    setSearchQuery,
    isSearching,
    quantity,
    setQuantityInput,
    avgPrice,
    setAvgPriceInput,
    currentPrice,
    isLoadingPrice,
    isAddingHolding,
  } = state;

  const searchInput = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  const isCrypto = 'selectedCoin' in state;
  const stock = isCrypto ? null : state.selectedStock;
  const selected = isCrypto ? state.selectedCoin : stock;
  const label = isCrypto ? '코인' : isGoldEtf ? 'ETF' : '종목';
  const priceInfo = isCrypto ? null : state.currentPriceInfo;
  const themeStyle = isGoldEtf ? THEME_STYLES.amber : THEME_STYLES.emerald;
  const isFund = stock?.instrumentType === 'fund';
  const averagePriceLabel = isCrypto ? '평균 매수가' : isFund ? '평균 매입 기준가' : '평균 매입가';
  const usdPriceLabel = formatUsdPrice(priceInfo?.sourcePrice);

  function changeSelection() {
    // 검색어만 남기고 이전 종목의 수량·가격 단위는 넘기지 않습니다.
    setQuantityInput('');
    setAvgPriceInput('');
    setSearchQuery(searchQuery);
    requestAnimationFrame(() => {
      searchInput.current?.focus();
      searchInput.current?.select();
    });
  }

  return (
    <div data-pwa-draft-value={selected?.code ?? ''}>
      <div className="relative" hidden={!!selected}>
        <Search aria-hidden className="pointer-events-none absolute left-3.5 top-3.5 h-4 w-4 text-slate-500" />
        <input
          ref={searchInput}
          type="text"
          aria-label={`${label} 검색`}
          value={searchQuery}
          onCompositionStart={() => { composing.current = true; }}
          onCompositionEnd={(e) => {
            composing.current = false;
            if (isCrypto) setSearchQuery(e.currentTarget.value);
          }}
          onChange={(e) => setSearchQuery(e.target.value, isCrypto && composing.current)}
          placeholder={`${label}명 입력`}
          className={`h-11 w-full rounded-xl border border-slate-200 bg-white pl-10 pr-9 text-base placeholder:text-slate-500 focus:outline-none focus:ring-2 ${themeStyle.focus}`}
        />
        {isSearching && (
          <Loader2 className={`absolute right-3 top-3.5 h-4 w-4 animate-spin ${themeStyle.accent}`} />
        )}

        {state.searchResults.length > 0 && !selected && (isCrypto ? (
          <SearchResults key={searchQuery} label={label} results={state.searchResults} onSelect={state.selectCoin} />
        ) : (
          <SearchResults key={searchQuery} label={label} results={state.searchResults} onSelect={state.selectStock} />
        ))}
      </div>

      {selected && (
        <>
          <div className={`flex items-center gap-2 rounded-xl border bg-white py-3 pl-3 pr-1 ${themeStyle.selectedCard}`}>
            <CircleCheck aria-hidden className={`h-[18px] w-[18px] shrink-0 ${themeStyle.accent}`} />
            <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-2 gap-y-1 break-keep [overflow-wrap:anywhere]">
              <div className="min-w-0">
                <p className="text-[15px] font-semibold leading-5 text-slate-900">{selected.name}</p>
                <p className="mt-0.5 text-xs text-slate-500">{getDisplayCode(selected)}</p>
              </div>
              {isLoadingPrice ? (
                <Loader2 className={`h-4 w-4 animate-spin ${themeStyle.accent}`} />
              ) : currentPrice != null ? (
                <div className="min-w-0 text-right tabular-nums">
                  <p className="font-semibold text-slate-900">
                    {isFund ? '기준가 ' : ''}
                    {stock ? formatStockPrice(currentPrice, stock.market) : formatCoinValue(currentPrice)}원
                  </p>
                  {isFund && priceInfo?.quoteAsOf ? (
                    <p className="text-xs text-slate-600">{priceInfo.quoteAsOf} 기준</p>
                  ) : null}
                  {usdPriceLabel && (
                    <p className="text-xs text-slate-600">{usdPriceLabel}</p>
                  )}
                </div>
              ) : <span role="status" className="text-xs text-amber-800">시세 조회 실패 · 평단 기준으로 평가합니다.</span>}
            </div>
            <button
              type="button"
              aria-label={`${selected.name} 변경`}
              className={`min-h-11 min-w-11 shrink-0 rounded-lg text-[13px] font-semibold hover:bg-slate-50 ${themeStyle.accent}`}
              onClick={changeSelection}
            >
              변경
            </button>
          </div>

          <div className="holding-fields">
            <AssetEntry icon={Layers} label={isFund ? '보유 좌수' : '보유 수량'} unit={isCrypto ? undefined : isFund ? '좌' : '주'}>
              <input
                type="text"
                inputMode={isCrypto || isFund ? 'decimal' : 'numeric'}
                aria-label={isFund ? '보유 좌수' : '보유 수량'}
                value={formatNumericDraft(quantity)}
                onChange={(e) => changeNumericDraft(e.target.value, setQuantityInput, isCrypto || isFund)}
                placeholder="0"
                className="asset-balance text-right"
              />
            </AssetEntry>
            <AssetEntry icon={WalletMinimal} label={averagePriceLabel} unit="원" optional>
              {isFund ? (
                <input
                  type="text"
                  inputMode="decimal"
                  aria-label="평균 매입 기준가 (선택)"
                  value={formatNumericDraft(avgPrice)}
                  onChange={(e) => changeNumericDraft(e.target.value, setAvgPriceInput, true)}
                  placeholder="0"
                  className="asset-balance text-right"
                />
              ) : (
                <FormattedIntegerInput
                  aria-label={stock?.market === 'US' ? '평균 매입가 (원 기준, 선택)' : `${averagePriceLabel} (선택)`}
                  value={avgPrice}
                  onValueChange={setAvgPriceInput}
                  placeholder="0"
                  className="asset-balance text-right"
                />
              )}
            </AssetEntry>
          </div>

          <button
            type="button"
            onClick={onAdd}
            disabled={isLoadingPrice || !quantity || !Number.isFinite(Number(quantity)) || !Number.isFinite(Number(avgPrice)) || isAddingHolding}
            className={`mt-3 flex min-h-11 w-full items-center justify-center gap-1 rounded-xl font-semibold text-white disabled:bg-slate-100 disabled:text-slate-500 ${themeStyle.button}`}
          >
            {!isAddingHolding && <Plus aria-hidden className="h-4 w-4" />}
            {isAddingHolding ? '추가 중...' : `${label} 추가`}
          </button>
        </>
      )}
    </div>
  );
}
