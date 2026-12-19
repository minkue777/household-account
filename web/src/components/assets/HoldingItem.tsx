'use client';

import type { ReactNode } from 'react';
import { ChartCandlestick, ChevronRight, ChevronUp, RefreshCw, Trash2, WalletMinimal } from 'lucide-react';
import { changeNumericDraft, formatNumericDraft } from '@/lib/utils/decimalInput';
import { calculateHoldingProfitLoss, calculateHoldingValue, isFundHolding } from '@/lib/assets/holdingValuation';
import type { CryptoHolding, StockHolding } from '@/types/asset';
import FormattedIntegerInput from '@/components/common/FormattedIntegerInput';
import { formatCoinValue, formatSignedWon, formatStockPrice, formatWon, profitColor, stockQuantityDraft } from './assetDisplay';

type Holding = CryptoHolding | StockHolding;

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
  const labelStyle = 'mb-1 block text-[13px] font-medium text-slate-600';
  const inputStyle = 'min-h-11 w-full rounded-lg border border-slate-300 bg-white px-2.5 text-base font-medium text-slate-900 outline-none focus:border-emerald-700 focus:ring-1 focus:ring-emerald-700';

  return (
    <div className="py-3 tabular-nums">
      <button
        type="button"
        aria-expanded="true"
        onClick={onClose}
        className="block w-full overflow-hidden rounded-xl border border-[#cce3db] bg-white text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-700"
      >
        <span className="flex items-center justify-between gap-2 px-3 py-2.5">
          <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 [overflow-wrap:anywhere]">
            <span className="text-balance text-base font-bold leading-5 text-[#192635]">{name}</span>
            {code && code !== name && (
              <span className="text-[13px] font-medium leading-[18px] tracking-normal text-slate-600">{code}</span>
            )}
          </span>
          <ChevronUp aria-hidden className="h-[18px] w-[18px] shrink-0 text-emerald-800" />
        </span>
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-[#daece5] bg-[#eff8f4] px-3 py-2.5">
          <span className="flex items-center gap-1.5 whitespace-nowrap text-sm font-semibold text-[#12614e]">
            {quote == null ? <WalletMinimal aria-hidden size={16} /> : <ChartCandlestick aria-hidden size={16} />}
            {quote != null ? (isFund ? '기준가' : '현재가') : '평가금액'}
          </span>
          <span className="ml-auto min-w-0 text-right text-[clamp(18px,5.2vw,20px)] font-bold leading-6 tracking-[-0.035em] text-[#162537] [overflow-wrap:anywhere]">
            {price}<span className="ml-0.5 text-[.75em] font-semibold">원</span>
          </span>
        </span>
      </button>

      <div className="mt-3 space-y-3">
        {onChangeName && (
          <div>
            <label htmlFor={nameInputId} className={labelStyle}>
              종목명
            </label>
            <input
              id={nameInputId}
              type="text"
              value={editName}
              onChange={(event) => onChangeName(event.target.value)}
              className={`${inputStyle} text-ellipsis focus:text-clip`}
            />
          </div>
        )}

        {!isManual ? (
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label
                htmlFor={quantityInputId}
                className={labelStyle}
              >
                {isFund ? '보유 좌수' : '수량'}
              </label>
              {isFund || isCrypto || fractionalQuantity ? (
                <input
                  id={quantityInputId}
                  type="text"
                  inputMode="decimal"
                  value={formatNumericDraft(editQuantity)}
                  onChange={(event) =>
                    changeNumericDraft(event.target.value, onChangeQuantity, true)
                  }
                  className={inputStyle}
                />
              ) : (
                <FormattedIntegerInput
                  id={quantityInputId}
                  value={editQuantity}
                  onValueChange={onChangeQuantity}
                  className={inputStyle}
                />
              )}
            </div>
            <div>
              <label htmlFor={avgPriceInputId} className={labelStyle}>
                {isCrypto ? '평단 매수가' : isFund ? '매입 기준가' : '평단'}
              </label>
              {isFund ? (
                <input
                  id={avgPriceInputId}
                  type="text"
                  inputMode="decimal"
                  value={formatNumericDraft(editAvgPrice)}
                  onChange={(event) =>
                    changeNumericDraft(event.target.value, onChangeAvgPrice, true)
                  }
                  placeholder="0"
                  className={inputStyle}
                />
              ) : (
                <FormattedIntegerInput
                  id={avgPriceInputId}
                  value={editAvgPrice.includes('.') ? formatWon(Number(editAvgPrice)) : editAvgPrice}
                  onValueChange={onChangeAvgPrice}
                  placeholder="0"
                  className={inputStyle}
                />
              )}
            </div>
          </div>
        ) : (
          <div>
            <label htmlFor={amountInputId} className={labelStyle}>
              금액
            </label>
            <FormattedIntegerInput
              id={amountInputId}
              value={editQuantity}
              onValueChange={onChangeQuantity}
              placeholder="0"
              className={inputStyle}
            />
          </div>
        )}
      </div>

      <div className="mt-4 flex items-center gap-2">
        <button
          type="button"
          onClick={onDelete}
          className="mr-auto flex h-11 items-center gap-1 px-1 text-sm font-medium text-rose-700"
        >
          <Trash2 aria-hidden className="h-4 w-4" />삭제
        </button>
        <button type="button" onClick={onClose} className="h-11 rounded-xl px-3 text-sm font-semibold text-slate-600">취소</button>
        <button
          type="button"
          onClick={onSave}
          disabled={(editName !== undefined && !editName.trim()) || !editQuantity || !Number.isFinite(Number(editQuantity)) || !Number.isFinite(Number(editAvgPrice)) || isSubmitting}
          className="h-11 min-w-[32%] rounded-xl bg-emerald-800 px-3 text-sm font-semibold text-white hover:bg-emerald-900 disabled:bg-slate-300"
        >
          {isSubmitting ? '저장 중...' : '저장'}
        </button>
      </div>
    </div>
  );
}
