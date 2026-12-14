import { timestampToDate, type DocumentData } from '@/platform/read-model/firestoreReadModel';
import type { Asset, CryptoHolding, StockHolding } from '@/types/asset';

const ASSET_SUB_TYPE_LABELS: Readonly<Record<string, string>> = {
  deposit: '예금', installment: '적금', insurance: '보험',
  physical: '실물', stock: '주식', credit: '신용대출', mortgage: '주택담보대출', jeonse: '전세대출',
};

function portfolioDocumentDate(value: unknown): Date {
  const timestamp = timestampToDate(value);
  if (timestamp) return timestamp;
  const parsed = typeof value === 'string' ? new Date(value) : undefined;
  return parsed && Number.isFinite(parsed.getTime()) ? parsed : new Date(0);
}

/**
 * Firestore 문서를 Asset 객체로 변환
 */
export function mapAssetData(id: string, data: DocumentData): Asset {
  const automation = data.automation ?? {};
  return {
    id,
    aggregateVersion:
      Number.isSafeInteger(data.aggregateVersion) && data.aggregateVersion > 0
        ? data.aggregateVersion
        : 1,
    householdId: data.householdId,
    name: data.name,
    type: data.type,
    subType: ASSET_SUB_TYPE_LABELS[data.subType] ?? data.subType,
    owner: data.ownerRef?.kind === 'household' ? '가구' : undefined,
    ownerRef:
      data.ownerRef?.kind === 'household'
        ? { kind: 'household' }
        : data.ownerRef?.kind === 'profile' && typeof data.ownerRef.profileId === 'string'
          ? { kind: 'profile', profileId: data.ownerRef.profileId }
          : undefined,
    currentBalance: data.currentBalance || 0,
    recurringContributionAmount: automation.recurringContributionAmount || 0,
    recurringContributionDay: automation.recurringContributionDay || 0,
    lastAutoContributionMonth: automation.lastAutoContributionMonth || '',
    loanInterestRate: automation.loanInterestRate || 0,
    loanRepaymentMethod: automation.loanRepaymentMethod || '',
    loanMonthlyPaymentAmount: automation.loanMonthlyPaymentAmount || 0,
    loanPaymentDay: automation.loanPaymentDay || 0,
    lastAutoRepaymentMonth: automation.lastAutoRepaymentMonth || '',
    costBasis: data.costBasis,
    initialInvestment: data.initialInvestment,
    currency: data.currency || 'KRW',
    memo: data.memo,
    icon: data.icon,
    color: data.color,
    isActive: data.lifecycleState === 'active',
    order: data.order || 0,
    stockCode: data.stockCode,
    quantity: data.quantity,
    createdAt: portfolioDocumentDate(data.createdAt),
    updatedAt: portfolioDocumentDate(data.updatedAt),
  };
}

/**
 * Firestore 문서를 StockHolding 객체로 변환
 */
export function mapStockData(id: string, data: DocumentData): StockHolding {
  return {
    id,
    aggregateVersion:
      Number.isSafeInteger(data.aggregateVersion) && data.aggregateVersion > 0
        ? data.aggregateVersion
        : 1,
    assetId: data.assetId,
    householdId: data.householdId,
    holdingType: data.holdingType || 'stock',
    stockCode: data.instrumentCode || '',
    stockName: data.instrumentName,
    market:
      data.market === 'KRX' ||
      data.market === 'US' ||
      data.market === 'KOFIA_FUND'
        ? data.market
        : 'UNRESOLVED',
    quantity: data.quantity ?? 0,
    avgPrice: data.averagePriceInWon,
    currentPrice: data.lastQuote?.priceInWon,
    instrumentType: data.instrumentType,
    priceScale: data.priceScale,
    quoteAsOf: data.quoteAsOf,
    createdAt: portfolioDocumentDate(data.createdAt),
    updatedAt: portfolioDocumentDate(data.updatedAt),
  };
}

export function mapCryptoData(id: string, data: DocumentData): CryptoHolding {
  return {
    id,
    aggregateVersion:
      Number.isSafeInteger(data.aggregateVersion) && data.aggregateVersion > 0
        ? data.aggregateVersion
        : 1,
    assetId: data.assetId,
    householdId: data.householdId,
    marketCode: data.instrumentCode,
    coinName: data.instrumentName,
    quantity: data.quantity,
    avgPrice: data.averagePriceInWon,
    currentPrice: data.lastQuote?.priceInWon,
    createdAt: portfolioDocumentDate(data.createdAt),
    updatedAt: portfolioDocumentDate(data.updatedAt),
  };
}
