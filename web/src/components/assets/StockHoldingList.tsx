'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import ConfirmDialog from '@/components/common/ConfirmDialog';
import { deleteStockHolding, updateStockHolding } from '@/lib/assetService';
import { isFundHolding } from '@/lib/assets/holdingValuation';
import type { StockHolding } from '@/types/asset';
import { portfolioQueries } from '@/features/portfolio/application/portfolioQueries';
import { getClientSessionMarker } from '@/composition/clientSessionScope';
import { useAppDialog } from '@/contexts/AppDialogContext';
import { HoldingEditorCard, HoldingSummaryCard, HoldingListHeader } from './HoldingItem';
import { stockQuantityDraft } from './assetDisplay';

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

function getHoldingType(holding: StockHolding) {
  return holding.holdingType || 'stock';
}

const DIVIDEND_BATCH_SIZE = 5;

function dividendCode(holding: StockHolding) {
  if (getHoldingType(holding) !== 'stock' || isFundHolding(holding) || holding.market === 'US') return '';
  const code = holding.stockCode.trim().toUpperCase();
  return /^[A-Z0-9]{1,64}$/.test(code) ? code : '';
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

function DividendSummary({ dividendInfo }: { dividendInfo?: DividendInfo | null }) {
  const dividendSummary = getDividendSummary(dividendInfo);
  const dividendYieldLabel =
    typeof dividendInfo?.dividendYield === 'number'
      ? `배당수익률 ${dividendInfo.dividendYield.toFixed(2)}%`
      : null;
  return (
    <>
      {dividendInfo === undefined ? (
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
    </>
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
  const codes = useMemo(() => Array.from(new Set(orderedHoldings.map(dividendCode).filter(Boolean))), [orderedHoldings]);
  const dividendCodesKey = JSON.stringify([...codes].sort());
  // 종목 집합이 바뀔 때만 다시 시작하되 첫 요청에는 화면 위쪽 종목을 담습니다.
  const displayOrder = useRef(codes);
  useEffect(() => { displayOrder.current = codes; }, [codes]);
  useEffect(() => {
    let active = true;
    const session = getClientSessionMarker();
    setDividendInfoMap({});
    const codes = displayOrder.current;
    async function loadDividends() {
      // 한 묶음의 결과를 먼저 표시하고 다음 묶음을 요청합니다.
      for (let i = 0; i < codes.length; i += DIVIDEND_BATCH_SIZE) {
        const batch = codes.slice(i, i + DIVIDEND_BATCH_SIZE);
        let items: DividendInfo[] = [];
        try {
          items = batch.length === 1
            ? [await portfolioQueries.getDividendProjection(batch[0])]
            : await portfolioQueries.getDividendProjections(batch);
        } catch (error) {
          if (active) console.error('배당 조회 오류:', error);
        }
        if (!active || session !== getClientSessionMarker()) return;
        const values = Object.fromEntries(batch.map(code => [code, items.find(item => item.code === code) ?? null]));
        setDividendInfoMap(prev => ({ ...prev, ...values }));
      }
    }
    void loadDividends();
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
      setEditQuantity(stockQuantityDraft(holding.quantity));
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
          fractionalQuantity={!Number.isInteger(editingHolding.quantity)}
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

    const code = dividendCode(holding);
    return (
      <HoldingSummaryCard key={holding.id} holding={holding} onOpen={() => handleOpenHolding(holding)}>
        {code && <DividendSummary dividendInfo={dividendInfoMap[code]} />}
      </HoldingSummaryCard>
    );
  };

  return (
    <>
      <HoldingListHeader title="보유 항목" canRefresh={hasRefreshableHolding} onRefresh={onRefresh} isRefreshing={isRefreshing} />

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
