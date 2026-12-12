'use client';

import { Asset, ASSET_TYPE_CONFIG, isGoldEtfSubType } from '@/types/asset';
import { formatLoanMetaParts, getAssetSignedBalance } from '@/lib/assets/assetMath';
import { formatSignedWon, formatWon, profitColor } from './assetDisplay';
import { ASSET_TYPE_ICON_COMPONENTS } from './assetIcons';

interface AssetCardProps {
  asset: Asset;
  lastChange?: {
    amount: number;
    date: string;
  };
  onClick: () => void;
}

export default function AssetCard({ asset, onClick }: AssetCardProps) {
  const config = ASSET_TYPE_CONFIG[asset.type];
  const iconColor = asset.color || config.color;
  const Icon = ASSET_TYPE_ICON_COMPONENTS[asset.type];

  // 시장형 자산: 수익률 계산 (평가금액 vs 투자원금)
  const isHoldingManaged =
    asset.type === 'stock' ||
    asset.type === 'crypto' ||
    (asset.type === 'gold' && isGoldEtfSubType(asset.subType));
  const signedBalance = getAssetSignedBalance(asset);
  const investmentBase = asset.initialInvestment || asset.costBasis || 0; // 투자원금 또는 평단가 합계
  const profitLoss = isHoldingManaged && investmentBase > 0 ? asset.currentBalance - investmentBase : 0;
  const profitLossRate = isHoldingManaged && investmentBase > 0 ? (profitLoss / investmentBase) * 100 : 0;
  const showProfitLoss = isHoldingManaged && investmentBase > 0;
  const isProfit = profitLoss > 0;
  const goldQuantityLabel =
    asset.type === 'gold' && !isGoldEtfSubType(asset.subType)
      ? typeof asset.quantity === 'number' && Number.isFinite(asset.quantity) && asset.quantity > 0
        ? `${asset.quantity}돈`
        : (() => {
            const match = asset.memo?.match(/(\d+(?:\.\d+)?)\s*돈/);
            return match ? `${match[1]}돈` : '';
          })()
      : '';
  const metaParts =
    asset.type === 'loan'
      ? [
          asset.subType,
          asset.owner,
          ...formatLoanMetaParts(asset),
        ].filter(Boolean)
      : asset.type === 'gold' && !isGoldEtfSubType(asset.subType)
        ? [
            asset.subType || config.label,
            asset.owner,
            goldQuantityLabel,
            asset.memo,
          ].filter(Boolean)
      : [
          asset.subType || config.label,
          asset.owner,
          asset.memo,
        ].filter(Boolean);

  return (
    <button
      onClick={onClick}
      className="flex w-full items-center gap-2.5 py-3.5 text-left tracking-tight transition-colors [@media(hover:hover)]:hover:bg-slate-50"
    >
      {/* 아이콘 */}
      <div
        className="grid h-9 w-9 shrink-0 place-items-center rounded-xl"
        style={{ backgroundColor: `color-mix(in srgb, ${iconColor} 12%, white)`, color: iconColor }}
      >
        <Icon className="w-5 h-5" />
      </div>

      {/* 이름 & 부가정보 */}
      <div className="flex-1 min-w-0">
        <h3 className="line-clamp-2 text-[15px] font-semibold leading-5 text-[#192635] [overflow-wrap:anywhere]" title={asset.name}>{asset.name}</h3>
        <p className="mt-0.5 truncate text-[13px] text-slate-500">
          {metaParts.join(' · ')}
        </p>
      </div>

      {/* 금액 & 수익률 (주식만) */}
      <div className="shrink-0 text-right">
        <p className="whitespace-nowrap font-semibold text-[#192635]">
          {formatWon(signedBalance)}
          <span className="ml-0.5 text-xs font-medium text-slate-500">원</span>
        </p>
        {showProfitLoss && (
          <p className={`mt-0.5 max-w-[min(43vw,180px)] text-[13px] font-semibold [overflow-wrap:anywhere] ml-auto ${profitColor(profitLoss)}`}>
            {isProfit ? '+' : ''}{profitLossRate.toFixed(2)}%
            <span className="ml-1 inline-block max-w-full">
              ({formatSignedWon(profitLoss)})
            </span>
          </p>
        )}
      </div>
    </button>
  );
}
