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
        className="my-auto flex max-h-[calc(100dvh-2rem)] w-full max-w-lg flex-col overflow-hidden rounded-2xl bg-white tracking-tight shadow-xl sm:max-h-[90dvh]"
      >
        <div className="winter-dialog-header flex shrink-0 items-center gap-2 pl-5 pr-3 py-3 sm:pl-6">
          <div
            className="mr-0.5 grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-white"
            style={{ color: asset.color || config.color }}
          >
            <Icon aria-hidden className="h-5 w-5" />
          </div>
          <div className="min-w-0">
            <h3 className="line-clamp-2 text-lg font-bold leading-snug [overflow-wrap:anywhere]" title={asset.name}>{asset.name}</h3>
            <p className="mt-0.5 truncate text-[13px] text-emerald-50">
              {[asset.subType || config.label, asset.owner].filter(Boolean).join(' · ')}
            </p>
          </div>
          <span className="winter-dialog-ornaments" aria-hidden="true" />
          <div className="flex shrink-0 items-center">
            <button
              type="button"
              onClick={onEditAsset}
              className="winter-dialog-icon rounded-lg p-2.5 transition-colors"
              title="수정"
              aria-label="자산 수정"
            >
              <Edit2 className="h-[17px] w-[17px]" />
            </button>
            <button
              type="button"
              onClick={onClose}
              className="winter-dialog-icon rounded-lg p-2.5 transition-colors"
              aria-label="닫기"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

        <div className="min-h-0 overflow-y-auto overscroll-contain">
          <dl className="flex flex-wrap items-end justify-between gap-x-3 gap-y-1 px-5 py-4 tabular-nums sm:px-6">
            <div className="min-w-0">
              <dt className="text-[13px] font-medium text-slate-600">{balanceLabel}</dt>
              <dd aria-label={balanceLabel} className="mt-1 text-[clamp(21px,6.5vw,27px)] font-bold leading-tight tracking-[-0.035em] text-[#162537] [overflow-wrap:anywhere]">
                {balanceUnavailable ? '확인 불가' : <>{formatWon(signedBalance)}<span className="ml-0.5 text-[.72em] font-semibold">원</span></>}
              </dd>
            </div>
            {showHoldingProfitLoss && (
              <div className={`ml-auto min-w-0 text-right [overflow-wrap:anywhere] ${profitColor(holdingProfitLoss)}`}>
                <dt className="sr-only">평가손익</dt>
                <dd className="text-lg font-bold leading-tight">
                  {holdingProfitLoss > 0 ? '+' : ''}{holdingProfitLossRate.toFixed(2)}%
                </dd>
                <dd className="mt-0.5 text-sm font-medium">{formatSignedWon(holdingProfitLoss)}원</dd>
              </div>
            )}
          </dl>

          {isHoldingManaged && !!holdingsError && <p role="alert" className="p-4 text-sm text-red-600">보유 내역을 불러오지 못했습니다. {holdingsReady ? '마지막 확인값입니다. ' : ''}<button className="underline" onClick={onRetryHoldings}>다시 시도</button></p>}
          {isStock && (
            <div role="group" aria-label="보유 항목 추가 방식" className="mx-5 flex rounded-xl bg-slate-100 p-1 sm:mx-6">
              {(['search', 'manual'] as const).map(mode => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setStockInputMode(mode)}
                  aria-pressed={stockInputMode === mode}
                  className="min-h-10 flex-1 rounded-lg text-sm font-medium text-slate-600 aria-pressed:bg-white aria-pressed:font-bold aria-pressed:text-emerald-800 aria-pressed:shadow-sm"
                >
                  {mode === 'search' ? '종목 검색' : '수동 추가'}
                </button>
              ))}
            </div>
          )}

          {(isStock || isGoldEtf) && (
            <div className="px-5 pb-4 pt-3 sm:px-6">
              {isGoldEtf || stockInputMode === 'search' ? (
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
              ) : (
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
            </div>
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

          <div className={`px-5 pb-4 pt-1 sm:px-6 ${isStock || isGoldEtf ? 'border-t-[6px] border-slate-100' : ''}`}>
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
