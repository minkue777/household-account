'use client';

import { formatNumericDraft, sanitizeDecimalInput } from '@/lib/utils/decimalInput';
import { useEffect, useMemo, useState } from 'react';
import { ChevronRight, ChevronUp, RefreshCw, Trash2 } from 'lucide-react';
import ConfirmDialog from '@/components/common/ConfirmDialog';
import { deleteStockHolding, updateStockHolding } from '@/lib/assetService';
import {
  calculateHoldingProfitLoss,
  calculateHoldingValue,
  isFundHolding,
} from '@/lib/assets/holdingValuation';
import { StockHolding } from '@/types/asset';
import { portfolioQueries } from '@/features/portfolio/application/portfolioQueries';
import { useAppDialog } from '@/contexts/AppDialogContext';
import { formatSignedWon, formatStockPrice, formatWon, profitColor } from './assetDisplay';
import FormattedIntegerInput from '@/components/common/FormattedIntegerInput';

interface DividendInfo {
  code: string;
  name: string;
  recentDividend: number | null;
  paymentDate: string | null;
  frequency: number | null;
  dividendYield: number | null;
  annualDividendPerShare: number | null;
  isEstimated: boolean;
}

interface StockHoldingListProps {
  holdings: StockHolding[];
  isLoading: boolean;
  readFailed?: boolean;
  isRefreshing: boolean;
  onRefresh: () => void;
  assetId: string;
}

interface HoldingSummaryCardProps {
  holding: StockHolding;
  dividendInfo?: DividendInfo | null;
  isLoadingDividend: boolean;
  onOpen: (holding: StockHolding) => void;
}

interface HoldingEditorCardProps {
  holding: StockHolding;
  editName: string;
  editQuantity: string;
  editAvgPrice: string;
  isSubmitting: boolean;
  onChangeName: (value: string) => void;
  onChangeQuantity: (value: string) => void;
  onChangeAvgPrice: (value: string) => void;
  onClose: () => void;
  onDelete: () => void;
  onSave: () => void;
}

function getHoldingType(holding: StockHolding) {
  return holding.holdingType || 'stock';
}

function getHoldingTypeLabel(holding: StockHolding) {
  const holdingType = getHoldingType(holding);

  if (holdingType === 'bond') {
    return '채권';
  }

  if (holdingType === 'cash') {
    return '예수금';
  }

  return '수동';
}

function supportsDividendInfo(holding: StockHolding) {
  return getHoldingType(holding) === 'stock' && !isFundHolding(holding) &&
    holding.market !== 'US' && /^[A-Z0-9]+$/i.test(holding.stockCode.trim());
}

function getDividendSummary(dividendInfo?: DividendInfo | null) {
  if (!dividendInfo) {
    return null;
  }

  if (
    !dividendInfo.isEstimated &&
    dividendInfo.recentDividend &&
    dividendInfo.recentDividend > 0 &&
    dividendInfo.frequency &&
    dividendInfo.frequency > 0
  ) {
    return `최근 지급 ${dividendInfo.recentDividend.toLocaleString()}원 · 연 ${dividendInfo.frequency}회`;
  }

  if (dividendInfo.annualDividendPerShare && dividendInfo.annualDividendPerShare > 0) {
    const prefix = dividendInfo.isEstimated ? '연간 추정' : '연간 배당';

    if (dividendInfo.frequency && dividendInfo.frequency > 0) {
      return `${prefix} ${dividendInfo.annualDividendPerShare.toLocaleString()}원 · 연 ${dividendInfo.frequency}회`;
    }

    return `${prefix} ${dividendInfo.annualDividendPerShare.toLocaleString()}원`;
  }

  return null;
}

function HoldingSummaryCard({
  holding,
  dividendInfo,
  isLoadingDividend,
  onOpen,
}: HoldingSummaryCardProps) {
  const holdingType = getHoldingType(holding);
  const isFund = isFundHolding(holding);
  const { avgPrice, currentPrice } = holding;
  const holdingProfitLoss = calculateHoldingProfitLoss(holding);
  const holdingProfitRate = avgPrice != null && avgPrice > 0 && currentPrice != null
    ? ((currentPrice - avgPrice) / avgPrice) * 100
    : null;
  const dividendSummary = getDividendSummary(dividendInfo);
  const dividendYieldLabel =
    typeof dividendInfo?.dividendYield === 'number'
      ? `배당수익률 ${dividendInfo.dividendYield.toFixed(2)}%`
      : null;
  const quantityLabel = isFund
    ? `좌수 ${holding.quantity.toLocaleString('ko-KR', { maximumFractionDigits: 4 })}좌`
    : `수량 ${holding.quantity.toLocaleString('ko-KR')}주`;

  return (
    <button
      type="button"
      aria-expanded="false"
      onClick={() => onOpen(holding)}
      className="block w-full py-3.5 text-left tabular-nums active:bg-emerald-50/60 [@media(hover:hover)]:hover:bg-emerald-50/40"
    >
      <span className="flex items-start justify-between gap-2">
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1 text-[15px] font-semibold leading-5 text-[#192635]">
            <span className="line-clamp-2 [overflow-wrap:anywhere]">{holding.stockName}</span>
            <ChevronRight aria-hidden className="h-3.5 w-3.5 shrink-0 text-slate-400" />
          </span>
          <span className="mt-1 block break-keep text-[13px] leading-[19px] text-slate-600 [overflow-wrap:anywhere]">
            {holdingType !== 'stock' ? getHoldingTypeLabel(holding) : (
              <>
                {quantityLabel}
                {!!avgPrice && (
                  <span className="ml-1 inline-block">· {isFund ? '매입 기준가' : '평단'} {formatStockPrice(avgPrice, holding.market)}원</span>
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
      {isLoadingDividend ? (
        <span className="mt-1 block text-xs text-slate-500">배당 정보를 불러오는 중입니다.</span>
      ) : dividendInfo === null ? (
        <span className="mt-1 block text-xs text-slate-600">배당 정보를 불러오지 못했습니다.</span>
      ) : (dividendSummary || dividendYieldLabel) && (
        <span className="mt-2 flex flex-wrap justify-between gap-x-2 gap-y-0.5 border-l-2 border-emerald-200 pl-2 text-xs leading-[17px] text-slate-600">
          {dividendSummary && <span>{dividendSummary}</span>}
          {dividendYieldLabel && <span className="font-medium text-emerald-800">{dividendYieldLabel}</span>}
          {dividendInfo?.paymentDate && !dividendInfo.isEstimated && (
            <span className="w-full">최근 지급일: {dividendInfo.paymentDate}</span>
          )}
        </span>
      )}
    </button>
  );
}

function HoldingEditorCard({
  holding,
  editName,
  editQuantity,
  editAvgPrice,
  isSubmitting,
  onChangeName,
  onChangeQuantity,
  onChangeAvgPrice,
  onClose,
  onDelete,
  onSave,
}: HoldingEditorCardProps) {
  const holdingType = getHoldingType(holding);
  const isFund = isFundHolding(holding);
  const nameInputId = `stock-holding-name-${holding.id}`;
  const quantityInputId = `stock-holding-quantity-${holding.id}`;
  const avgPriceInputId = `stock-holding-average-price-${holding.id}`;
  const amountInputId = `stock-holding-amount-${holding.id}`;
  const quote = holdingType === 'stock' ? holding.currentPrice : null;
  const labelStyle = 'mb-1 block text-[13px] font-medium text-slate-600';
  const inputStyle = 'min-h-11 w-full rounded-lg border border-slate-300 bg-white px-2.5 text-base font-medium text-slate-900 outline-none focus:border-emerald-700 focus:ring-1 focus:ring-emerald-700';

  return (
    <div className="py-3 tabular-nums">
      <button
        type="button"
        aria-expanded="true"
        onClick={onClose}
        className="flex min-h-11 w-full items-center gap-2 text-left"
      >
        <span className="min-w-0 flex-1">
          <span className="block break-keep text-[15px] font-bold leading-5 text-emerald-900 [overflow-wrap:anywhere]">{holding.stockName}</span>
          <span className="text-xs text-slate-600 [overflow-wrap:anywhere]">
            {holdingType === 'stock' ? holding.stockCode : getHoldingTypeLabel(holding)}
          </span>
        </span>
        <span className="max-w-[48%] text-right [overflow-wrap:anywhere]">
          <span className="block text-xs text-slate-600">{quote != null ? (isFund ? '기준가' : '현재가') : '평가금액'}</span>
          <span className="text-base font-semibold text-slate-900">
            {quote != null ? formatStockPrice(quote, holding.market) : formatWon(calculateHoldingValue(holding))}원
          </span>
        </span>
        <ChevronUp aria-hidden className="h-4 w-4 shrink-0 text-emerald-800" />
      </button>

      <div className="mt-3 space-y-3">
        <div>
          <label htmlFor={nameInputId} className={labelStyle}>
            종목명
          </label>
          <input
            id={nameInputId}
            type="text"
            value={editName}
            onChange={(event) => onChangeName(event.target.value)}
            className={inputStyle}
          />
        </div>

        {holdingType === 'stock' ? (
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label
                htmlFor={quantityInputId}
                className={labelStyle}
              >
                {isFund ? '보유 좌수' : '수량'}
              </label>
              {isFund ? (
                <input
                  id={quantityInputId}
                  type="text"
                  inputMode="decimal"
                  value={formatNumericDraft(editQuantity)}
                  onChange={(event) =>
                    onChangeQuantity(sanitizeDecimalInput(event.target.value))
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
                {isFund ? '매입 기준가' : '평단'}
              </label>
              {isFund ? (
                <input
                  id={avgPriceInputId}
                  type="text"
                  inputMode="decimal"
                  value={formatNumericDraft(editAvgPrice)}
                  onChange={(event) =>
                    onChangeAvgPrice(sanitizeDecimalInput(event.target.value))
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
          disabled={!editName.trim() || !editQuantity || !Number.isFinite(Number(editQuantity)) || !Number.isFinite(Number(editAvgPrice)) || isSubmitting}
          className="h-11 min-w-[32%] rounded-xl bg-emerald-800 px-3 text-sm font-semibold text-white hover:bg-emerald-900 disabled:bg-slate-300"
        >
          {isSubmitting ? '저장 중...' : '저장'}
        </button>
      </div>
    </div>
  );
}

export default function StockHoldingList({
  holdings,
  isLoading,
  readFailed = false,
  isRefreshing,
  onRefresh,
  assetId,
}: StockHoldingListProps) {
  const { showAlert } = useAppDialog();
  const [editingHolding, setEditingHolding] = useState<StockHolding | null>(null);
  const [editName, setEditName] = useState('');
  const [editQuantity, setEditQuantity] = useState('');
  const [editAvgPrice, setEditAvgPrice] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [dividendInfoMap, setDividendInfoMap] = useState<Record<string, DividendInfo | null>>({});
  const [pendingDeleteHolding, setPendingDeleteHolding] = useState<StockHolding | null>(null);

  const stockHoldings = useMemo(
    () => holdings.filter((holding) => getHoldingType(holding) === 'stock'),
    [holdings]
  );
  const manualHoldings = useMemo(
    () => holdings.filter((holding) => getHoldingType(holding) !== 'stock'),
    [holdings]
  );
  const orderedHoldings = useMemo(
    () => [...stockHoldings, ...manualHoldings],
    [manualHoldings, stockHoldings]
  );

  // 시세·수량 snapshot이 바뀌어도 조회 대상 종목이 같으면 다시 요청하지 않습니다.
  const dividendCodesKey = JSON.stringify(
    Array.from(new Set(holdings.filter(supportsDividendInfo).map((holding) => holding.stockCode))).sort()
  );
  useEffect(() => {
    let active = true;
    setDividendInfoMap({});
    const codes: string[] = JSON.parse(dividendCodesKey);
    codes.forEach(async (code) => {
      try {
        const data = await portfolioQueries.getDividendProjection(code);
        if (active) setDividendInfoMap((prev) => ({ ...prev, [code]: data }));
      } catch (error) {
        if (!active) return;
        console.error('배당 조회 오류:', error);
        setDividendInfoMap((prev) => ({ ...prev, [code]: null }));
      }
    });
    return () => { active = false; };
  }, [assetId, dividendCodesKey]);

  const resetEditingState = () => {
    setEditingHolding(null);
    setEditName('');
    setEditQuantity('');
    setEditAvgPrice('');
  };

  const handleOpenHolding = (holding: StockHolding) => {
    if (editingHolding?.id === holding.id) {
      resetEditingState();
      return;
    }

    setEditingHolding(holding);
    setEditName(holding.stockName);

    if (getHoldingType(holding) === 'stock') {
      setEditQuantity(holding.quantity.toString());
      setEditAvgPrice(holding.avgPrice?.toString() || '');
    } else {
      setEditQuantity((holding.currentPrice || 0).toString());
      setEditAvgPrice('');
    }
  };

  const handleSaveHolding = async () => {
    if (!editingHolding || isSubmitting || !editName.trim() || !editQuantity || !Number.isFinite(Number(editQuantity)) || !Number.isFinite(Number(editAvgPrice))) {
      return;
    }

    setIsSubmitting(true);

    try {
      let pendingUpdate: Promise<void>;
      if (getHoldingType(editingHolding) === 'stock') {
        pendingUpdate = updateStockHolding(editingHolding.id, assetId, {
          stockName: editName.trim(),
          quantity: Number(editQuantity),
          avgPrice: editAvgPrice ? Number(editAvgPrice) : 0,
        }, editingHolding.aggregateVersion, editingHolding);
      } else {
        pendingUpdate = updateStockHolding(editingHolding.id, assetId, {
          stockName: editName.trim(),
          quantity: 1,
          currentPrice: parseInt(editQuantity, 10),
        }, editingHolding.aggregateVersion, editingHolding);
      }

      resetEditingState();
      await pendingUpdate;
    } catch (error) {
      console.error('보유 항목 수정 오류:', error);
      void showAlert('보유 항목 수정에 실패했습니다.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDeleteHolding = async () => {
    if (!pendingDeleteHolding) {
      return;
    }

    try {
      const pendingDelete = deleteStockHolding(
        pendingDeleteHolding.id,
        assetId,
        pendingDeleteHolding.aggregateVersion,
        pendingDeleteHolding
      );
      resetEditingState();
      setPendingDeleteHolding(null);
      await pendingDelete;
    } catch (error) {
      console.error('보유 항목 삭제 오류:', error);
      void showAlert('보유 항목 삭제에 실패했습니다.');
    }
  };

  const hasRefreshableHolding = stockHoldings.some((holding) => !!holding.stockCode);

  const renderHoldingItem = (holding: StockHolding) => {
    if (editingHolding?.id === holding.id) {
      return (
        <HoldingEditorCard
          key={holding.id}
          holding={holding}
          editName={editName}
          editQuantity={editQuantity}
          editAvgPrice={editAvgPrice}
          isSubmitting={isSubmitting}
          onChangeName={setEditName}
          onChangeQuantity={setEditQuantity}
          onChangeAvgPrice={setEditAvgPrice}
          onClose={resetEditingState}
          onDelete={() => setPendingDeleteHolding(holding)}
          onSave={() => void handleSaveHolding()}
        />
      );
    }

    return (
      <HoldingSummaryCard
        key={holding.id}
        holding={holding}
        dividendInfo={supportsDividendInfo(holding) ? dividendInfoMap[holding.stockCode] : undefined}
        isLoadingDividend={supportsDividendInfo(holding) && dividendInfoMap[holding.stockCode] === undefined}
        onOpen={handleOpenHolding}
      />
    );
  };

  return (
    <>
      <div className="flex min-h-11 items-center justify-between border-b border-slate-200">
        <h4 className="text-[15px] font-semibold text-slate-800">보유 항목</h4>
        {hasRefreshableHolding ? (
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

      {readFailed && orderedHoldings.length === 0 ? null : isLoading ? (
        <div className="py-8 text-center text-slate-400">로딩 중입니다.</div>
      ) : orderedHoldings.length === 0 ? (
        <div className="py-8 text-center text-slate-400">보유 항목이 없습니다.</div>
      ) : (
        <div className="divide-y divide-slate-200">{orderedHoldings.map(renderHoldingItem)}</div>
      )}

      <ConfirmDialog
        isOpen={!!pendingDeleteHolding}
        title="보유 항목 삭제"
        message={
          pendingDeleteHolding
            ? `"${pendingDeleteHolding.stockName}"을(를) 삭제하시겠습니까?`
            : ''
        }
        confirmLabel="삭제"
        cancelLabel="취소"
        variant="danger"
        onConfirm={() => {
          void handleDeleteHolding();
        }}
        onCancel={() => setPendingDeleteHolding(null)}
      />
    </>
  );
}
