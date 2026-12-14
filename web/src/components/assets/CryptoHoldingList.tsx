'use client';

import { useState } from 'react';
import type { CryptoHolding } from '@/types/asset';
import ConfirmDialog from '@/components/common/ConfirmDialog';
import { deleteCryptoHolding, updateCryptoHolding } from '@/lib/assetService';
import { useAppDialog } from '@/contexts/AppDialogContext';
import { HoldingEditorCard, HoldingListHeader, HoldingSummaryCard } from './HoldingItem';

interface CryptoHoldingListProps {
  holdings: CryptoHolding[];
  isLoading: boolean;
  readFailed?: boolean;
  isRefreshing: boolean;
  onRefresh: () => void;
  assetId: string;
}

export default function CryptoHoldingList({
  holdings,
  isLoading,
  readFailed = false,
  isRefreshing,
  onRefresh,
  assetId,
}: CryptoHoldingListProps) {
  const { showAlert } = useAppDialog();
  const [editingHolding, setEditingHolding] = useState<CryptoHolding | null>(null);
  const [editQuantity, setEditQuantity] = useState('');
  const [editAvgPrice, setEditAvgPrice] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [pendingDeleteHolding, setPendingDeleteHolding] = useState<CryptoHolding | null>(null);

  const handleEditHolding = (holding: CryptoHolding) => {
    setEditingHolding(holding);
    setEditQuantity(holding.quantity.toLocaleString('en-US', { maximumFractionDigits: 20, useGrouping: false }));
    setEditAvgPrice(holding.avgPrice?.toString() || '');
  };

  const handleSaveHolding = async () => {
    if (!editingHolding || isSubmitting || !editQuantity || !Number.isFinite(Number(editQuantity)) || !Number.isFinite(Number(editAvgPrice))) {
      return;
    }

    setIsSubmitting(true);
    try {
      const pendingUpdate = updateCryptoHolding(editingHolding.id, assetId, {
        quantity: Number(editQuantity),
        avgPrice: editAvgPrice ? Number(editAvgPrice) : undefined,
      }, editingHolding.aggregateVersion, editingHolding);
      setEditingHolding(null);
      await pendingUpdate;
    } catch (error) {
      console.error('코인 수정 오류:', error);
      void showAlert('코인 수정에 실패했습니다.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDeleteHolding = async () => {
    if (!pendingDeleteHolding) {
      return;
    }

    try {
      const pendingDelete = deleteCryptoHolding(
        pendingDeleteHolding.id,
        assetId,
        pendingDeleteHolding.aggregateVersion,
        pendingDeleteHolding
      );
      setEditingHolding(null);
      setPendingDeleteHolding(null);
      await pendingDelete;
    } catch (error) {
      console.error('코인 삭제 오류:', error);
      void showAlert('코인 삭제에 실패했습니다.');
    }
  };

  return (
    <>
      <HoldingListHeader title="보유 코인" canRefresh={holdings.length > 0} onRefresh={onRefresh} isRefreshing={isRefreshing} />

      {readFailed && holdings.length === 0 ? null : isLoading ? (
        <div className="py-8 text-center text-slate-500">로딩 중입니다.</div>
      ) : holdings.length === 0 ? (
        <div className="py-8 text-center text-slate-500">보유 코인이 없습니다.</div>
      ) : (
        <div className="divide-y divide-slate-200">
          {holdings.map((holding) =>
            editingHolding?.id === holding.id ? (
              <HoldingEditorCard
                key={holding.id}
                holding={holding}
                editQuantity={editQuantity}
                editAvgPrice={editAvgPrice}
                isSubmitting={isSubmitting}
                onChangeQuantity={setEditQuantity}
                onChangeAvgPrice={setEditAvgPrice}
                onClose={() => setEditingHolding(null)}
                onDelete={() => setPendingDeleteHolding(holding)}
                onSave={() => void handleSaveHolding()}
              />
            ) : (
              <HoldingSummaryCard key={holding.id} holding={holding} onOpen={() => handleEditHolding(holding)} />
            )
          )}
        </div>
      )}

      <ConfirmDialog
        isOpen={!!pendingDeleteHolding}
        title="보유 코인 삭제"
        message={
          pendingDeleteHolding
            ? `"${pendingDeleteHolding.coinName}"을(를) 삭제하시겠습니까?`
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
