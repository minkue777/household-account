'use client';

import type { ReactNode } from 'react';
import { ArrowLeft, Check, ChevronRight, Coins, Layers3, RefreshCw, Tag, Trash2, WalletMinimal } from 'lucide-react';
import { changeNumericDraft, formatNumericDraft } from '@/lib/utils/decimalInput';
import { calculateHoldingProfitLoss, calculateHoldingValue, isFundHolding } from '@/lib/assets/holdingValuation';
import type { CryptoHolding, StockHolding } from '@/types/asset';
import FormattedIntegerInput from '@/components/common/FormattedIntegerInput';
import { formatCoinValue, formatSignedWon, formatStockPrice, formatWon, profitColor, stockQuantityDraft } from './assetDisplay';
import './asset-form.css';

type Holding = CryptoHolding | StockHolding;

export interface HoldingListProps<T extends Holding> {
  holdings: T[];
  isLoading: boolean;
  readFailed?: boolean;
  isRefreshing: boolean;
  onRefresh: () => void;
  assetId: string;
  accountName?: string;
  renderModal?: (content: ReactNode, onBack?: () => void) => ReactNode;
}

export function HoldingListHeader({ title, canRefresh, onRefresh, isRefreshing }: {
  title: string;
  canRefresh: boolean;
  onRefresh: () => void;
  isRefreshing: boolean;
}) {
  return (
    <div className="flex min-h-11 items-center justify-between border-b border-slate-200">
      <h4 className="text-[15px] font-semibold text-slate-800">{title}</h4>
      {canRefresh ? (
        <button
          onClick={onRefresh}
          disabled={isRefreshing}
          className="flex min-h-11 items-center gap-1 text-[13px] font-semibold text-emerald-800 hover:text-emerald-950 disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
          {isRefreshing ? '갱신 중...' : '시세 갱신'}
        </button>
      ) : null}
    </div>
  );
}

interface HoldingSummaryCardProps {
  holding: Holding;
  onOpen: () => void;
  children?: ReactNode;
}

interface HoldingEditorCardProps {
  accountName?: string;
  holding: Holding;
  editName?: string;
  editQuantity: string;
  fractionalQuantity?: boolean;
  editAvgPrice: string;
  isSubmitting: boolean;
  onChangeName?: (value: string) => void;
  onChangeQuantity: (value: string) => void;
  onChangeAvgPrice: (value: string) => void;
  onClose: () => void;
  onDelete: () => void;
  onSave: () => void;
}

function getHoldingTypeLabel(holding: StockHolding) {
  const holdingType = holding.holdingType;

  if (holdingType === 'bond') {
    return '채권';
  }

  if (holdingType === 'cash') {
    return '예수금';
  }

  return '수동';
}

export function HoldingSummaryCard({ holding, onOpen, children }: HoldingSummaryCardProps) {
  const isCrypto = 'coinName' in holding;
  const isManual = !isCrypto && holding.holdingType && holding.holdingType !== 'stock';
  const isFund = !isCrypto && isFundHolding(holding);
  const { avgPrice, currentPrice } = holding;
  const holdingProfitLoss = calculateHoldingProfitLoss(holding);
  const holdingProfitRate = avgPrice != null && avgPrice > 0 && currentPrice != null
    ? ((currentPrice - avgPrice) / avgPrice) * 100
    : null;
  const quantityLabel = isCrypto
    ? `수량 ${formatCoinValue(holding.quantity)}`
    : isFund
      ? `좌수 ${holding.quantity.toLocaleString('ko-KR', { maximumFractionDigits: 4 })}좌`
      : `수량 ${formatNumericDraft(stockQuantityDraft(holding.quantity))}주`;

  return (
    <button
      type="button"
      id={`holding-row-${holding.id}`}
      aria-expanded="false"
      onClick={onOpen}
      className="block w-full py-3.5 text-left tabular-nums active:bg-emerald-50/60 [@media(hover:hover)]:hover:bg-emerald-50/40"
    >
      <span className="flex items-start justify-between gap-2">
        <span className="min-w-0 flex-1">
          {/* 화살표 자리는 미리 비워 두고 마지막 글자와 같은 줄에 표시합니다. */}
          <span className="block pr-4 text-balance text-[15px] font-semibold leading-5 text-[#192635] [overflow-wrap:anywhere]">
            {isCrypto ? holding.coinName : holding.stockName}
            <ChevronRight aria-hidden className="ml-0.5 -mr-4 inline-block h-3.5 w-3.5 align-[-2px] text-slate-400" />
          </span>
          {isCrypto && <span className="mt-0.5 block text-xs text-slate-500">{holding.marketCode}</span>}
          <span className="mt-1 block break-keep text-[13px] leading-[19px] text-slate-600 [overflow-wrap:anywhere]">
            {isManual ? getHoldingTypeLabel(holding) : (
              <>
                {quantityLabel}
                {!!avgPrice && (
                  <span className="ml-1 inline-block">· {isFund ? '매입 기준가' : '평단'} {isCrypto ? formatCoinValue(avgPrice) : formatStockPrice(avgPrice, holding.market)}원</span>
                )}
              </>
            )}
          </span>
        </span>
        <span className="max-w-[48%] text-right [overflow-wrap:anywhere]">
          <span className="block text-[16px] font-semibold leading-5 text-[#192635]">{formatWon(calculateHoldingValue(holding))}원</span>
          {holdingProfitRate != null && (
            <span className={`mt-1 flex flex-wrap justify-end gap-x-1 text-[13px] font-semibold leading-[19px] ${profitColor(holdingProfitLoss)}`}>
              <span>{holdingProfitRate > 0 ? '+' : ''}{holdingProfitRate.toFixed(2)}%</span>
              <span className="font-medium">({formatSignedWon(holdingProfitLoss)}원)</span>
            </span>
          )}
        </span>
      </span>
      {children}
    </button>
  );
}

export function HoldingEditorCard({
  accountName,
  holding,
  editName,
  editQuantity,
  fractionalQuantity,
  editAvgPrice,
  isSubmitting,
  onChangeName,
  onChangeQuantity,
  onChangeAvgPrice,
  onClose,
  onDelete,
  onSave,
}: HoldingEditorCardProps) {
  const isCrypto = 'coinName' in holding;
  const isManual = !isCrypto && holding.holdingType && holding.holdingType !== 'stock';
  const isFund = !isCrypto && isFundHolding(holding);
  const nameInputId = `holding-name-${holding.id}`;
  const quantityInputId = `holding-quantity-${holding.id}`;
  const avgPriceInputId = `holding-average-price-${holding.id}`;
  const amountInputId = `holding-amount-${holding.id}`;
  const name = isCrypto ? holding.coinName : holding.stockName;
  const code = isCrypto ? holding.marketCode : isManual ? getHoldingTypeLabel(holding) : holding.stockCode;
  const quote = isManual ? null : holding.currentPrice;
  const price = quote == null ? formatWon(calculateHoldingValue(holding))
    : isCrypto ? formatCoinValue(quote) : formatStockPrice(quote, holding.market);
  const priceLabel = quote == null ? '평가금액' : isFund ? '기준가' : '현재가';
  const unit = isCrypto ? holding.marketCode.split('-').pop() : isFund ? '좌' : '주';

  return (
    <div className="min-h-0 overflow-y-auto overscroll-contain">
      <h3 aria-label={accountName || '보유 목록'}>
        <button
          type="button"
          autoFocus
          aria-expanded="true"
          aria-label={`${name} 편집 닫고 ${accountName || '보유'} 목록으로 돌아가기`}
          onClick={onClose}
          aria-describedby={`holding-price-${holding.id}`}
          className="holding-editor-header block w-full text-left text-white"
        >
          <span className="flex min-h-11 items-center gap-1.5">
            <ArrowLeft aria-hidden size={19} className="-ml-1 shrink-0" />
            <span className="min-w-0 truncate text-[15px] font-semibold">{accountName || '보유 목록'}</span>
            <span className="ml-auto max-w-[55%] truncate text-[13px] font-medium tracking-wide text-blue-100">{code}</span>
          </span>
          <span id={`holding-price-${holding.id}`} className="holding-editor-quote">
            <span className="max-w-full">
              <span className="block text-[13px] font-medium text-blue-100">{priceLabel}</span>
              <span className="mt-0.5 block text-[clamp(22px,6.8vw,28px)] font-bold leading-tight tracking-[-0.035em] [overflow-wrap:anywhere]">
                {price}<span className="ml-0.5 text-[.7em] font-semibold">원</span>
              </span>
            </span>
          </span>
        </button>
      </h3>

      <div className="px-5 pb-5 sm:px-6">
        <div className="asset-entry">
          <label className="asset-caption" htmlFor={nameInputId}>
            <Tag aria-hidden />{isCrypto ? '코인명' : '종목명'}
          </label>
          {onChangeName ? (
            <textarea
              id={nameInputId}
              rows={1}
              value={editName}
              onChange={event => onChangeName(event.target.value.replace(/[\r\n]+/g, ' '))}
              onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.preventDefault(); }}
              className="holding-name col-span-2 w-full min-w-0 resize-none text-right text-base font-semibold leading-snug text-slate-900 outline-none"
            />
          ) : (
            <output id={nameInputId} className="col-span-2 text-right text-base font-semibold text-slate-900">{name}</output>
          )}
        </div>
        {isManual ? (
          <div className="asset-entry">
            <label htmlFor={amountInputId} className="asset-caption"><WalletMinimal aria-hidden />금액</label>
            <FormattedIntegerInput
              id={amountInputId}
              value={editQuantity}
              onValueChange={onChangeQuantity}
              placeholder="0"
              className="text-right"
            />
            <span className="text-sm text-slate-600">원</span>
          </div>
        ) : (
          <>
            <div className="asset-entry">
              <label htmlFor={quantityInputId} className="asset-caption">
                <Layers3 aria-hidden />{isFund ? '보유 좌수' : '수량'}
              </label>
              {isFund || isCrypto || fractionalQuantity ? (
                <input
                  id={quantityInputId}
                  type="text"
                  inputMode="decimal"
                  value={formatNumericDraft(editQuantity)}
                  onChange={event => changeNumericDraft(event.target.value, onChangeQuantity, true)}
                  className="text-right"
                />
              ) : (
                <FormattedIntegerInput
                  id={quantityInputId}
                  value={editQuantity}
                  onValueChange={onChangeQuantity}
                  className="text-right"
                />
              )}
              <span className="text-sm text-slate-600">{unit}</span>
            </div>
            <div className="asset-entry">
              <label htmlFor={avgPriceInputId} className="asset-caption">
                <Coins aria-hidden />{isCrypto ? '평단 매수가' : isFund ? '매입 기준가' : '평단'}
              </label>
              {isFund ? (
                <input
                  id={avgPriceInputId}
                  type="text"
                  inputMode="decimal"
                  value={formatNumericDraft(editAvgPrice)}
                  onChange={event => changeNumericDraft(event.target.value, onChangeAvgPrice, true)}
                  placeholder="0"
                  className="text-right"
                />
              ) : (
                <FormattedIntegerInput
                  id={avgPriceInputId}
                  value={editAvgPrice.includes('.') ? formatWon(Number(editAvgPrice)) : editAvgPrice}
                  onValueChange={onChangeAvgPrice}
                  placeholder="0"
                  className="text-right"
                />
              )}
              <span className="text-sm text-slate-600">원</span>
            </div>
          </>
        )}

        <div className="mt-5 flex items-center gap-2">
          <button type="button" onClick={onDelete} className="mr-2 flex min-h-11 items-center gap-1 text-sm font-medium text-rose-700">
            <Trash2 aria-hidden size={16} />삭제
          </button>
          <button type="button" onClick={onClose} className="h-11 flex-1 rounded-xl bg-slate-100 text-[15px] font-semibold text-slate-700">취소</button>
          <button
            type="button"
            onClick={onSave}
            disabled={(editName !== undefined && !editName.trim()) || !editQuantity || !Number.isFinite(Number(editQuantity)) || !Number.isFinite(Number(editAvgPrice)) || isSubmitting}
            className="winter-dialog-primary flex h-11 flex-[1.4] items-center justify-center gap-1.5 rounded-xl text-[15px] font-semibold text-white disabled:bg-slate-300"
          >
            <Check aria-hidden size={17} />{isSubmitting ? '저장 중...' : '저장'}
          </button>
        </div>
      </div>
    </div>
  );
}
