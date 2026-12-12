'use client';

import { useEffect, useState } from 'react';
import {
  Asset,
  ASSET_TYPE_CONFIG,
  CryptoHolding,
  StockHolding,
  isGoldEtfSubType,
} from '@/types/asset';
import ModalOverlay from '@/components/common/ModalOverlay';
import { X, Edit2 } from 'lucide-react';
import { useStockHoldingManager } from '@/lib/utils/useStockHoldingManager';
import { useCryptoHoldingManager } from '@/lib/utils/useCryptoHoldingManager';
import { getAssetSignedBalance } from '@/lib/assets/assetMath';
import { formatSignedWon, formatWon, profitColor } from './assetDisplay';
import { ASSET_TYPE_ICON_COMPONENTS } from './assetIcons';
import StockSearchForm from './StockSearchForm';
import StockHoldingList from './StockHoldingList';
import ManualHoldingForm from './ManualHoldingForm';
import CryptoSearchForm from './CryptoSearchForm';
import CryptoHoldingList from './CryptoHoldingList';
import { useAppDialog } from '@/contexts/AppDialogContext';

interface AssetHistoryModalProps {
  isOpen: boolean;
  onClose: () => void;
  asset: Asset | null;
  onEditAsset: () => void;
  stockHoldings: readonly StockHolding[];
  cryptoHoldings: readonly CryptoHolding[];
  stockHoldingsReady: boolean;
  cryptoHoldingsReady: boolean;
  stockHoldingsError?: unknown;
  cryptoHoldingsError?: unknown;
  onRetryHoldings?: () => void;
}

export default function AssetHistoryModal({
  isOpen,
  onClose,
  asset,
  onEditAsset,
  stockHoldings,
  cryptoHoldings,
  stockHoldingsReady,
  cryptoHoldingsReady,
  stockHoldingsError,
  cryptoHoldingsError,
  onRetryHoldings,
}: AssetHistoryModalProps) {
  const { showAlert } = useAppDialog();
  const stockManager = useStockHoldingManager({
    isOpen,
    asset,
    holdingsSnapshot: stockHoldings,
    holdingsReady: stockHoldingsReady,
  });
  const cryptoManager = useCryptoHoldingManager({
    isOpen,
    asset,
    holdingsSnapshot: cryptoHoldings,
    holdingsReady: cryptoHoldingsReady,
  });
  const [stockInputMode, setStockInputMode] = useState<'search' | 'manual'>('search');

  useEffect(() => {
    if (isOpen) {
      setStockInputMode('search');
    }
  }, [asset?.id, isOpen]);

  if (!isOpen || !asset) return null;

  const config = ASSET_TYPE_CONFIG[asset.type];
  const Icon = ASSET_TYPE_ICON_COMPONENTS[asset.type];
  const isStock = asset.type === 'stock';
  const isCrypto = asset.type === 'crypto';
  const isGoldEtf = asset.type === 'gold' && isGoldEtfSubType(asset.subType);
  const isHoldingManaged = isStock || isCrypto || isGoldEtf;
  const holdingsError = isCrypto ? cryptoHoldingsError : stockHoldingsError;
  const holdingsReady = isCrypto ? cryptoHoldingsReady : stockHoldingsReady;
  const balanceUnavailable = isHoldingManaged && !!holdingsError && !holdingsReady;
  const signedBalance =
    (isStock || isGoldEtf) && stockHoldingsReady
      ? stockManager.totalHoldingValue
      : isCrypto && cryptoHoldingsReady
        ? cryptoManager.totalHoldingValue
        : getAssetSignedBalance(asset);
  const investmentBase = asset.initialInvestment || asset.costBasis || 0;
  const holdingProfitLoss =
    isHoldingManaged && investmentBase > 0 ? signedBalance - investmentBase : 0;
  const holdingProfitLossRate =
    isHoldingManaged && investmentBase > 0 ? (holdingProfitLoss / investmentBase) * 100 : 0;
  const showHoldingProfitLoss = isHoldingManaged && investmentBase > 0 && !balanceUnavailable;
  const balanceLabel = isHoldingManaged ? '평가금액' : '현재 금액';

  return (
    <ModalOverlay onClose={onClose}>
      <div
        role="dialog"
        aria-label={asset.name}
        aria-modal="true"
        className="my-auto flex max-h-[90dvh] w-full max-w-lg flex-col overflow-hidden rounded-[20px] bg-white tracking-tight shadow-xl"
      >
        <div className="winter-dialog-header grid shrink-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 px-4 py-3">
          <div
            className="grid h-10 w-10 place-items-center rounded-xl bg-white"
            style={{ color: asset.color || config.color }}
          >
            <Icon className="h-5 w-5" />
          </div>
          <div className="min-w-0">
            <h3 className="line-clamp-2 text-[17px] font-bold leading-snug [overflow-wrap:anywhere]" title={asset.name}>{asset.name}</h3>
            <p className="mt-0.5 truncate text-[13px] text-emerald-50">
              {[asset.subType || config.label, asset.owner].filter(Boolean).join(' · ')}
            </p>
          </div>
          <div className="flex items-center gap-0.5">
            <button
              type="button"
              onClick={onEditAsset}
              className="winter-dialog-icon rounded-lg p-2.5 transition-colors"
              title="수정"
              aria-label="자산 수정"
            >
              <Edit2 className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={onClose}
              className="winter-dialog-icon rounded-lg p-2.5 transition-colors"
              aria-label="닫기"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="min-h-0 overflow-y-auto overscroll-contain">
          <dl className="flex flex-wrap items-end justify-between gap-x-3 gap-y-1 border-b border-slate-200 px-4 py-4 tabular-nums">
            <div className="min-w-0">
              <dt className="text-[13px] font-medium text-slate-600">{balanceLabel}</dt>
              <dd aria-label={balanceLabel} className="mt-1 text-[clamp(21px,6vw,26px)] font-bold leading-tight tracking-[-0.035em] text-[#162537] [overflow-wrap:anywhere]">
                {balanceUnavailable ? '확인 불가' : `${formatWon(signedBalance)}원`}
              </dd>
            </div>
            {showHoldingProfitLoss && (
              <div className={`ml-auto text-right ${profitColor(holdingProfitLoss)}`}>
                <dt className="sr-only">평가손익</dt>
                <dd className="text-[17px] font-bold">
                  {holdingProfitLoss > 0 ? '+' : ''}{holdingProfitLossRate.toFixed(2)}%
                </dd>
                <dd className="text-sm font-semibold">{formatSignedWon(holdingProfitLoss)}원</dd>
              </div>
            )}
          </dl>

          {isHoldingManaged && !!holdingsError && <p role="alert" className="p-4 text-sm text-red-600">보유 내역을 불러오지 못했습니다. {holdingsReady ? '마지막 확인값입니다. ' : ''}<button className="underline" onClick={onRetryHoldings}>다시 시도</button></p>}
          {isStock && (
            <div className="flex gap-5 px-4 pt-1">
              {(['search', 'manual'] as const).map(mode => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setStockInputMode(mode)}
                  aria-pressed={stockInputMode === mode}
                  className="h-11 border-b-2 border-transparent text-sm font-semibold text-slate-500 aria-pressed:border-emerald-700 aria-pressed:text-emerald-800"
                >
                  {mode === 'search' ? '종목 검색' : '수동 추가'}
                </button>
              ))}
            </div>
          )}

          {(isStock || isGoldEtf) && stockInputMode === 'search' && (
            <StockSearchForm
              theme={isGoldEtf ? 'amber' : 'emerald'}
              searchLabel={isGoldEtf ? 'ETF 검색' : '종목 검색'}
              searchPlaceholder={isGoldEtf ? 'ETF명 입력' : '종목명 입력'}
              addButtonLabel={isGoldEtf ? 'ETF 추가' : '종목 추가'}
              state={{
                searchQuery: stockManager.searchQuery,
                setSearchQuery: stockManager.setSearchQuery,
                searchResults: stockManager.searchResults,
                isSearching: stockManager.isSearching,
                selectedStock: stockManager.selectedStock,
                selectStock: stockManager.selectStock,
                quantity: stockManager.quantity,
                setQuantityInput: stockManager.setQuantityInput,
                avgPrice: stockManager.avgPrice,
                setAvgPriceInput: stockManager.setAvgPriceInput,
                currentPrice: stockManager.currentPrice,
                currentPriceInfo: stockManager.currentPriceInfo,
                isLoadingPrice: stockManager.isLoadingPrice,
                isAddingHolding: stockManager.isAddingHolding,
              }}
              onAdd={async () => {
                if (await stockManager.addHolding() === false) {
                  await showAlert('보유 종목 추가에 실패했습니다.');
                }
              }}
            />
          )}

          {isStock && stockInputMode === 'manual' && (
            <ManualHoldingForm
              name={stockManager.manualName}
              onNameChange={stockManager.setManualName}
              currentValue={stockManager.manualCurrentValue}
              onCurrentValueChange={stockManager.setManualCurrentValueInput}
              isAdding={stockManager.isAddingManualHolding}
              onAdd={async () => {
                if (await stockManager.addManualHolding() === false) {
                  await showAlert('보유 항목 추가에 실패했습니다.');
                }
              }}
            />
          )}

          {isCrypto && (
            <CryptoSearchForm
              state={{
                searchQuery: cryptoManager.searchQuery,
                setSearchQuery: cryptoManager.setSearchQuery,
                searchResults: cryptoManager.searchResults,
                isSearching: cryptoManager.isSearching,
                selectedCoin: cryptoManager.selectedCoin,
                selectCoin: cryptoManager.selectCoin,
                quantity: cryptoManager.quantity,
                setQuantityInput: cryptoManager.setQuantityInput,
                avgPrice: cryptoManager.avgPrice,
                setAvgPriceInput: cryptoManager.setAvgPriceInput,
                currentPrice: cryptoManager.currentPrice,
                isLoadingPrice: cryptoManager.isLoadingPrice,
                isAddingHolding: cryptoManager.isAddingHolding,
              }}
              onAdd={async () => {
                if (await cryptoManager.addHolding() === false) {
                  await showAlert('코인 추가에 실패했습니다.');
                }
              }}
            />
          )}

          <div className="px-4 pb-4 pt-2">
            {isStock || isGoldEtf ? (
              <StockHoldingList
                holdings={stockManager.holdings}
                isLoading={stockManager.isLoadingHoldings && !stockHoldingsError}
                readFailed={!!stockHoldingsError}
                isRefreshing={stockManager.isRefreshingPrices}
                onRefresh={stockManager.refreshHoldingPrices}
                assetId={asset.id}
              />
            ) : isCrypto ? (
              <CryptoHoldingList
                holdings={cryptoManager.holdings}
                isLoading={cryptoManager.isLoadingHoldings && !cryptoHoldingsError}
                readFailed={!!cryptoHoldingsError}
                isRefreshing={cryptoManager.isRefreshingPrices}
                onRefresh={cryptoManager.refreshHoldingPrices}
                assetId={asset.id}
              />
            ) : (
              <div className="py-8 text-center text-slate-400">
                {asset.memo || '메모가 없습니다.'}
              </div>
            )}
          </div>
        </div>
      </div>
    </ModalOverlay>
  );
}
