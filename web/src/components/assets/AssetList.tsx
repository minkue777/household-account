'use client';

import { useState, useRef, useCallback, useMemo } from 'react';
import { Asset } from '@/types/asset';
import { updateAssetOrders } from '@/lib/assetService';
import AssetCard from './AssetCard';
import { Plus } from 'lucide-react';
import { useAppDialog } from '@/contexts/AppDialogContext';
import { useLongPressDrag } from '@/platform/interaction/longPressGesture';

interface AssetListProps {
  assets: Asset[];
  allAssets?: Asset[];
  onAssetClick: (asset: Asset) => void;
  onAddClick: () => void;
}

export default function AssetList({
  assets,
  allAssets = assets,
  onAssetClick,
  onAddClick,
}: AssetListProps) {
  const { showAlert } = useAppDialog();
  // 활성 자산만 필터링, order 순 정렬
  const activeAssets = useMemo(() => assets
    .filter((a) => a.isActive)
    .sort((a, b) => a.order - b.order), [assets]);

  // 드래그 상태
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const [isReordering, setIsReordering] = useState(false);
  const reorderInFlightRef = useRef(false);

  // 순서 변경 적용
  const applyReorder = useCallback(async (fromId: string, toId: string) => {
    if (fromId === toId || reorderInFlightRef.current) return;

    const fromIndex = activeAssets.findIndex((a) => a.id === fromId);
    const toIndex = activeAssets.findIndex((a) => a.id === toId);

    if (fromIndex === -1 || toIndex === -1) return;

    // 새 순서 배열 생성 (insert sort 방식)
    const newOrder = [...activeAssets];
    const [movedItem] = newOrder.splice(fromIndex, 1);
    newOrder.splice(toIndex, 0, movedItem);

    // 서버는 전체 활성 자산의 버전과 순서를 확인합니다. 다른 명의의 자리는 유지합니다.
    const reorderedIds = new Map(activeAssets.map((asset, index) => [asset.id, newOrder[index].id]));
    const ordered = allAssets === assets ? activeAssets
      : allAssets.filter(asset => asset.isActive).sort((a, b) => a.order - b.order);
    const updates = ordered.map((asset, order) => ({
      id: reorderedIds.get(asset.id) ?? asset.id,
      order,
    }));

    reorderInFlightRef.current = true;
    setIsReordering(true);
    try {
      await updateAssetOrders(updates);
    } catch (error) {
      console.error('순서 변경 오류:', error);
      void showAlert(
        '자산 순서를 변경하지 못했습니다. 다시 시도해 주세요.',
        '순서 변경 실패'
      );
    } finally {
      reorderInFlightRef.current = false;
      setIsReordering(false);
    }
  }, [activeAssets, allAssets, assets, showAlert]);

  const clearDrag = useCallback(() => {
    setDraggedId(null);
    setDragOverId(null);
  }, []);

  const touch = useLongPressDrag({
    disabled: isReordering,
    onStart: setDraggedId,
    onHover: setDragOverId,
    onCancel: clearDrag,
    findTarget(x, y, sourceId) {
      for (const element of document.elementsFromPoint(x, y)) {
        const id = element.closest<HTMLElement>('[data-asset-id]')?.dataset.assetId;
        if (id && id !== sourceId) return id;
      }
      return null;
    },
    onDrop(sourceId, targetId) {
      clearDrag();
      if (targetId) void applyReorder(sourceId, targetId);
    },
  });

  // 데스크톱 드래그 시작
  const handleDragStart = (e: React.DragEvent, assetId: string) => {
    if (reorderInFlightRef.current || touch.isTouching()) {
      e.preventDefault();
      return;
    }
    setDraggedId(assetId);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', assetId);
  };

  // 데스크톱 드래그 오버
  const handleDragOver = (e: React.DragEvent, assetId: string) => {
    if (reorderInFlightRef.current) return;
    e.preventDefault();
    if (draggedId && draggedId !== assetId) {
      setDragOverId(assetId);
    }
  };

  // 데스크톱 드래그 종료
  const handleDragEnd = () => {
    if (!reorderInFlightRef.current && draggedId && dragOverId) {
      void applyReorder(draggedId, dragOverId);
    }
    clearDrag();
  };

  const handleAssetClick = (asset: Asset) => {
    if (!touch.suppressClick()) onAssetClick(asset);
  };

  return (
    <div className="ledger-summary-card">
      <div className="winter-day-title mb-1 flex items-center">
        <h3 className="text-[17px] font-bold tracking-tight">보유 현황</h3>
        <div className="winter-day-actions flex grow items-center">
          <button
            onClick={onAddClick}
            className="-mr-2 flex h-11 items-center gap-1 rounded-lg px-2 text-sm font-semibold hover:bg-white/15"
          >
            <Plus className="h-4 w-4" />
            추가
          </button>
        </div>
      </div>

      {/* 자산 목록 */}
      {activeAssets.length === 0 ? (
        <div className="text-center py-8">
          <p className="text-slate-400 mb-4">등록된 자산이 없습니다.</p>
          <button
            onClick={onAddClick}
            className="inline-flex items-center gap-2 px-4 py-2 bg-emerald-800 text-white rounded-lg hover:bg-emerald-900 transition-colors"
          >
            <Plus className="w-4 h-4" />
            자산 추가
          </button>
        </div>
      ) : (
        <div
          className="divide-y divide-[#e6edf1]"
          aria-busy={isReordering}
          onTouchMove={touch.move}
          onTouchEnd={touch.end}
          onTouchCancel={touch.cancel}
        >
          {activeAssets.map((asset) => {
            const isDragging = draggedId === asset.id;
            const isDragOver = dragOverId === asset.id;

            return (
              <div
                key={asset.id}
                data-asset-id={asset.id}
                draggable={!isReordering && !touch.touching}
                onDragStart={(e) => handleDragStart(e, asset.id)}
                onDragOver={(e) => handleDragOver(e, asset.id)}
                onDragEnd={handleDragEnd}
                onDragLeave={() => setDragOverId(null)}
                onTouchStart={(e) => touch.start(e, asset.id)}
                onContextMenu={(event) => {
                  if (touch.isTouching()) event.preventDefault();
                }}
                className={`relative transition-all select-none ${
                  isDragging ? 'opacity-50 scale-95' : ''
                } ${isDragOver ? 'bg-blue-50' : ''}`}
                style={{ touchAction: 'pan-y' }}
              >
                {/* 드롭 인디케이터 */}
                {isDragOver && (
                  <div className="absolute left-0 right-0 top-0 h-0.5 bg-blue-500" />
                )}

                {/* 자산 카드 */}
                <AssetCard
                  asset={asset}
                  onClick={() => handleAssetClick(asset)}
                />
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
