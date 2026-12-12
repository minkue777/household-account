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
  const isHoldingProfit = holdingProfitLoss >= 0;

  return (
    <ModalOverlay onClose={onClose}>
      <div className="m-4 flex max-h-[90vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl bg-white shadow-xl">
        <div className="winter-dialog-header grid shrink-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 px-4 py-3">
          <div
            className="flex h-10 w-10 items-center justify-center rounded-full bg-white"
            style={{ color: asset.color || config.color }}
          >
            <Icon className="h-5 w-5" />
          </div>
          <h3 className="truncate text-lg font-bold" title={asset.name}>{asset.name}</h3>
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
          <p className="col-span-2 col-start-2 break-keep text-sm text-emerald-50/90 [overflow-wrap:anywhere]">
            {asset.subType ? `${asset.subType} · ` : ''}
            {isHoldingManaged ? '평가금액 ' : ''}
            {balanceUnavailable ? '확인 불가' : `${signedBalance.toLocaleString()}원`}
          </p>
          {showHoldingProfitLoss && (
            <p
              className={`col-span-2 col-start-2 mt-1 text-sm font-medium [overflow-wrap:anywhere] ${
                isHoldingProfit ? 'text-rose-200' : 'text-sky-200'
              }`}
            >
              {isHoldingProfit ? '+' : ''}
              {holdingProfitLossRate.toFixed(2)}%
              <span className="ml-1">
                ({isHoldingProfit ? '+' : ''}
                {holdingProfitLoss.toLocaleString()}원)
              </span>
            </p>
          )}
        </div>

        {isHoldingManaged && !!holdingsError && <p role="alert" className="p-4 text-sm text-red-600">보유 내역을 불러오지 못했습니다. {holdingsReady ? '마지막 확인값입니다. ' : ''}<button className="underline" onClick={onRetryHoldings}>다시 시도</button></p>}
        {isStock && (
          <div className="border-b border-emerald-100 bg-emerald-50 px-4 pt-4">
            <div className="mb-4 flex gap-2">
              <button
                type="button"
                onClick={() => setStockInputMode('search')}
                className={`rounded-full px-3 py-1.5 text-sm transition-all ${
                  stockInputMode === 'search'
                    ? 'bg-emerald-800 text-white'
                    : 'bg-white text-slate-600 hover:bg-slate-50'
                }`}
              >
                종목 검색
              </button>
              <button
                type="button"
                onClick={() => setStockInputMode('manual')}
                className={`rounded-full px-3 py-1.5 text-sm transition-all ${
                  stockInputMode === 'manual'
                    ? 'bg-emerald-800 text-white'
                    : 'bg-white text-slate-600 hover:bg-slate-50'
                }`}
              >
                수동 추가
              </button>
            </div>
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

        <div className="flex-1 overflow-y-auto p-4">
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
    </ModalOverlay>
  );
}
