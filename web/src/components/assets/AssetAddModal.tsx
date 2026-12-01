'use client';

import { sanitizeDecimalInput } from '@/lib/utils/decimalInput';
import { useEffect, useRef, useState } from 'react';
import { getClientSessionScope } from '@/composition/clientSessionScope';
import { createHouseholdCommandId, HouseholdCommandError } from '@/platform/functions-api/householdCommandClient';
import { useInstrumentSearch } from '@/lib/utils/useInstrumentSearch';
import { getSeoulCalendarParts } from '@/lib/utils/date';
import {
  AssetInput,
  AssetOwnerOption,
  AssetType,
  ASSET_TYPE_CONFIG,
  LoanRepaymentMethod,
  isGoldEtfSubType,
} from '@/types/asset';
import { addAsset, addCryptoHolding, addStockHolding, type PositionCreateAttempt } from '@/lib/assetService';
import ModalOverlay from '@/components/common/ModalOverlay';
import FormattedIntegerInput from '@/components/common/FormattedIntegerInput';
import { X, Trash2 } from 'lucide-react';
import {
  AssetMemoField,
  AssetTypeGrid,
  LoanRepaymentFields,
  PhysicalGoldFields,
  SavingsRecurringFields,
} from './AssetFormFields';
import StockSearchForm, { StockSearchState } from './StockSearchForm';
import CryptoSearchForm, { CryptoSearchState } from './CryptoSearchForm';
import { HOUSEHOLD_OWNER_OPTION } from '@/lib/assets/memberOptions';
import { calculateHoldingValue } from '@/lib/assets/holdingValuation';
import { portfolioQueries } from '@/features/portfolio/application/portfolioQueries';
import { useAppDialog } from '@/contexts/AppDialogContext';
import { getGoldPricePerDon, type GoldPriceData } from '@/lib/utils/useGoldHolding';

interface AssetAddModalProps {
  isOpen: boolean;
  onClose: () => void;
  defaultType?: AssetType;
  defaultOwnerKey?: string;
  ownerOptions: AssetOwnerOption[];
}

interface PendingStockHolding {
  stockCode: string;
  stockName: string;
  market: 'KRX' | 'US' | 'KOFIA_FUND';
  quantity: number;
  avgPrice?: number;
  currentPrice?: number;
  instrumentType?: 'stock' | 'etf' | 'etn' | 'fund';
  priceScale?: number;
  quoteAsOf?: string;
}

interface PendingCryptoHolding {
  marketCode: string;
  coinName: string;
  quantity: number;
  avgPrice?: number;
  currentPrice?: number;
}

const PLACEHOLDERS: Record<AssetType, string> = {
  savings: '예: 비상금 통장, 체크카드',
  stock: '예: 주식계좌, ISA, 연금저축',
  crypto: '예: 업비트, 빗썸, 코인원',
  property: '예: 전세보증금, 청약통장',
  gold: '예: KRX 금현물, 금통장',
  loan: '예: 전세대출, 신용대출',
};

function isGoldRelatedStockName(name: string) {
  return /(골드|금\s*현물|금\s*선물|금은선물)/i.test(name);
}

function sanitizeNumericInput(rawValue: string) {
  return rawValue.replace(/[^0-9]/g, '');
}

function getCurrentYearMonth() {
  const now = getSeoulCalendarParts();
  return `${now.year}-${String(now.month).padStart(2, '0')}`;
}

function getEffectiveContributionDay(dayOfMonth: number) {
  const now = getSeoulCalendarParts();
  const lastDayOfMonth = new Date(now.year, now.month, 0).getDate();
  return Math.min(dayOfMonth, lastDayOfMonth);
}

function resolveInitialOwnerKey(defaultOwnerKey: string | undefined, ownerOptions: AssetOwnerOption[]) {
  return defaultOwnerKey && ownerOptions.some((option) => option.key === defaultOwnerKey)
    ? defaultOwnerKey
    : ownerOptions[0]?.key || HOUSEHOLD_OWNER_OPTION;
}

export default function AssetAddModal(props: AssetAddModalProps) {
  const session = getClientSessionScope();
  const key = JSON.stringify([session?.householdId, session?.principalUid, session?.memberId, session?.sessionGeneration, props.defaultType, props.defaultOwnerKey]);
  return props.isOpen ? <AssetAddForm key={key} {...props} /> : null;
}

function AssetAddForm({
  isOpen,
  onClose,
  defaultType = 'savings',
  defaultOwnerKey,
  ownerOptions,
}: AssetAddModalProps) {
  const { showAlert } = useAppDialog();
  const [draftSession] = useState(getClientSessionScope);
  const sameSession = () => getClientSessionScope() === draftSession;
  const [name, setName] = useState('');
  const [type, setType] = useState<AssetType>(defaultType);
  const [subType, setSubType] = useState(() => ASSET_TYPE_CONFIG[defaultType].subTypes[0] || '');
  const [ownerKey, setOwnerKey] = useState(() => resolveInitialOwnerKey(defaultOwnerKey, ownerOptions));
  const [balance, setBalance] = useState('');
  const [goldQuantity, setGoldQuantity] = useState('');
  const [goldPrice, setGoldPrice] = useState<GoldPriceData | null>(null);
  const [isLoadingGoldPrice, setIsLoadingGoldPrice] = useState(false);
  const [goldPriceRequest, setGoldPriceRequest] = useState(0);
  const [recurringContributionAmount, setRecurringContributionAmount] = useState('');
  const [recurringContributionDay, setRecurringContributionDay] = useState('');
  const [loanInterestRate, setLoanInterestRate] = useState('');
  const [loanRepaymentMethod, setLoanRepaymentMethod] = useState<LoanRepaymentMethod | ''>('');
  const [loanMonthlyPaymentAmount, setLoanMonthlyPaymentAmount] = useState('');
  const [loanPaymentDay, setLoanPaymentDay] = useState('');
  const [memo, setMemo] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [accountRequest, setAccountRequest] = useState<{ id: string; input: AssetInput }>();
  const [createdAssetId, setCreatedAssetId] = useState<string>();
  const nextPositionAttempt = useRef<PositionCreateAttempt>({});
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const [quantity, setQuantity] = useState('');
  const [avgPrice, setAvgPrice] = useState('');
  const [pendingHoldings, setPendingHoldings] = useState<PendingStockHolding[]>([]);

  const [coinQuantity, setCoinQuantity] = useState('');
  const [coinAvgPrice, setCoinAvgPrice] = useState('');
  const [pendingCryptoHoldings, setPendingCryptoHoldings] = useState<PendingCryptoHolding[]>([]);

  const isGoldEtf = type === 'gold' && isGoldEtfSubType(subType);
  const isPhysicalGold = type === 'gold' && !isGoldEtf;
  const goldAmount = Number(goldQuantity);
  const goldValue = goldPrice ? Math.round(getGoldPricePerDon(goldPrice) * goldAmount) : 0;
  const canSubmitGold = Number.isFinite(goldAmount) && goldAmount > 0
    && goldPrice !== null && !isLoadingGoldPrice
    && Number.isSafeInteger(goldValue) && goldValue > 0;
  const isStockLikeAsset = type === 'stock' || isGoldEtf;
  const remainingPositions = isStockLikeAsset ? pendingHoldings : type === 'crypto' ? pendingCryptoHoldings : [];
  const isSavingsInstallment = type === 'savings' && subType === '적금';
  const isLoanAsset = type === 'loan';
  const isScheduledLoan =
    isLoanAsset &&
    (loanRepaymentMethod === '원리금균등상환' || loanRepaymentMethod === '원금균등상환');

  const stockSearch = useInstrumentSearch({ enabled: isOpen && isStockLikeAsset, scopeKey: type + ':' + subType,
    search: portfolioQueries.searchStocks, fetchQuote: portfolioQueries.getStockQuote });
  const cryptoSearch = useInstrumentSearch({ enabled: isOpen && type === 'crypto', scopeKey: type,
    search: portfolioQueries.searchCrypto, fetchQuote: portfolioQueries.getCryptoQuote });
  const { selected: selectedStock, quote: currentPriceInfo } = stockSearch;
  const currentPrice = currentPriceInfo?.price ?? null;
  const { selected: selectedCoin } = cryptoSearch;
  const coinCurrentPrice = cryptoSearch.quote?.price ?? null;

  const resetStockForm = () => { stockSearch.reset(); setQuantity(''); setAvgPrice(''); };

  const resetCryptoForm = () => { cryptoSearch.reset(); setCoinQuantity(''); setCoinAvgPrice(''); };

  useEffect(() => {
    let cancelled = false;
    setGoldPrice(null);
    setIsLoadingGoldPrice(isPhysicalGold);
    if (isPhysicalGold) {
      void portfolioQueries.getPhysicalGoldQuote().then((quote) => {
        if (cancelled || !Number.isFinite(quote.priceInWon) || quote.priceInWon <= 0) return;
        setGoldPrice({
          pricePerDon: quote.priceInWon,
          buyPricePerDon: quote.priceInWon,
          sellPricePerDon: quote.priceInWon,
          timestamp: quote.observedAt,
        });
      }).catch((error) => {
        console.error('금 시세 조회 오류:', error);
      }).finally(() => {
        if (!cancelled) setIsLoadingGoldPrice(false);
      });
    }
    return () => { cancelled = true; };
  }, [isPhysicalGold, goldPriceRequest]);

  useEffect(() => {
    setName('');
    setBalance('');
    setGoldQuantity('');
    setRecurringContributionAmount('');
    setRecurringContributionDay('');
    setLoanInterestRate('');
    setLoanRepaymentMethod('');
    setLoanMonthlyPaymentAmount('');
    setLoanPaymentDay('');
    setMemo('');
    setPendingHoldings([]);
    setPendingCryptoHoldings([]);
    resetStockForm();
    resetCryptoForm();
  }, [type]);

  useEffect(() => {
    if (!ASSET_TYPE_CONFIG[type].subTypes.includes(subType)) {
      setSubType(ASSET_TYPE_CONFIG[type].subTypes[0] || '');
    }
  }, [subType, type]);

  const handleAddPendingHolding = () => {
    if (!selectedStock || !quantity || !Number.isFinite(Number(quantity)) || !Number.isFinite(Number(avgPrice))) {
      return;
    }

    setPendingHoldings((prev) => [
      ...prev,
      {
        stockCode: selectedStock.code,
        stockName: selectedStock.name,
        market: selectedStock.market,
        quantity: Number(quantity),
        avgPrice: avgPrice ? Number(avgPrice) : undefined,
        currentPrice: currentPrice ?? undefined,
        instrumentType:
          currentPriceInfo?.instrumentType || selectedStock.instrumentType || 'stock',
        priceScale: currentPriceInfo?.priceScale || selectedStock.priceScale || 1,
        quoteAsOf: currentPriceInfo?.quoteAsOf,
      },
    ]);
    resetStockForm();
  };

  const handleAddPendingCryptoHolding = () => {
    if (!selectedCoin || !coinQuantity || !Number.isFinite(Number(coinQuantity))) {
      return;
    }

    setPendingCryptoHoldings((prev) => [
      ...prev,
      {
        marketCode: selectedCoin.code,
        coinName: selectedCoin.name,
        quantity: parseFloat(coinQuantity),
        avgPrice: coinAvgPrice ? parseInt(coinAvgPrice, 10) : undefined,
        currentPrice: coinCurrentPrice ?? undefined,
      },
    ]);
    resetCryptoForm();
  };

  const handleRemovePendingHolding = (index: number) => {
    if (index === 0) nextPositionAttempt.current = {};
    setPendingHoldings((prev) => prev.filter((_, i) => i !== index));
  };

  const handleRemovePendingCryptoHolding = (index: number) => {
    if (index === 0) nextPositionAttempt.current = {};
    setPendingCryptoHoldings((prev) => prev.filter((_, i) => i !== index));
  };

  const handleSubmit = async () => {
    if (!sameSession() || isSubmitting || !name.trim() || (isPhysicalGold && !canSubmitGold)) {
      return;
    }

    const selectedOwner = ownerOptions.find(option => option.key === ownerKey);
    if (!createdAssetId && !accountRequest && !selectedOwner) {
      await showAlert('선택한 명의를 사용할 수 없습니다. 명의를 다시 선택해 주세요.');
      return;
    }
    setIsSubmitting(true);
    let assetId = createdAssetId;
    try {
      const input: AssetInput = {
        name: name.trim(),
        type,
        subType: subType || undefined,
        owner: selectedOwner?.label ?? HOUSEHOLD_OWNER_OPTION,
        ownerRef: selectedOwner?.ownerRef ?? { kind: 'household' },
        currentBalance: isPhysicalGold ? goldValue
          : isStockLikeAsset || type === 'crypto' ? 0 : parseInt(balance, 10) || 0,
        ...(isPhysicalGold ? { quantity: goldAmount } : {}),
        recurringContributionAmount: isSavingsInstallment
          ? parseInt(recurringContributionAmount, 10) || 0
          : 0,
        recurringContributionDay: isSavingsInstallment
          ? parseInt(recurringContributionDay, 10) || 0
          : 0,
        lastAutoContributionMonth:
          isSavingsInstallment &&
          (parseInt(recurringContributionAmount, 10) || 0) > 0 &&
          (parseInt(recurringContributionDay, 10) || 0) > 0 &&
          getSeoulCalendarParts().day >= getEffectiveContributionDay(parseInt(recurringContributionDay, 10))
            ? getCurrentYearMonth()
            : '',
        loanInterestRate: isLoanAsset ? parseFloat(loanInterestRate) || 0 : 0,
        loanRepaymentMethod: isLoanAsset ? loanRepaymentMethod || undefined : undefined,
        loanMonthlyPaymentAmount:
          isScheduledLoan ? parseInt(loanMonthlyPaymentAmount, 10) || 0 : 0,
        loanPaymentDay: isScheduledLoan ? parseInt(loanPaymentDay, 10) || 0 : 0,
        lastAutoRepaymentMonth:
          isScheduledLoan &&
          (parseFloat(loanInterestRate) || 0) > 0 &&
          (parseInt(loanMonthlyPaymentAmount, 10) || 0) > 0 &&
          (parseInt(loanPaymentDay, 10) || 0) > 0 &&
          getSeoulCalendarParts().day >= getEffectiveContributionDay(parseInt(loanPaymentDay, 10))
            ? getCurrentYearMonth()
            : '',
        currency: 'KRW',
        memo: memo.trim() || undefined,
        isActive: true,
        order: Date.now(),
      };

      if (!remainingPositions.length) {
        const pending = assetId ? undefined : addAsset(input);
        onClose();
        await pending;
        return;
      }

      if (!assetId) {
        const request = accountRequest ?? { id: createHouseholdCommandId('portfolio-create'), input };
        setAccountRequest(request);
        assetId = await addAsset(request.input, request.id, draftSession);
      }
      if (!mounted.current || !sameSession()) return;
      setCreatedAssetId(assetId);
      // Each success confirms the parent version used to create the next position.
      for (const holding of remainingPositions) {
        if (!mounted.current || !sameSession()) return;
        if ('stockCode' in holding) {
          await addStockHolding({ ...holding, assetId }, nextPositionAttempt.current);
          setPendingHoldings(rows => rows.filter(row => row !== holding));
        } else {
          await addCryptoHolding({ ...holding, assetId }, nextPositionAttempt.current);
          setPendingCryptoHoldings(rows => rows.filter(row => row !== holding));
        }
        nextPositionAttempt.current = {};
      }
      if (mounted.current && sameSession()) onClose();
    } catch (error) {
      if (!sameSession() || (!mounted.current && remainingPositions.length)) return;
      if (!assetId && error instanceof HouseholdCommandError && !error.retryable) setAccountRequest(undefined);
      console.error('자산 추가 오류:', error);
      await showAlert(assetId
        ? '계좌는 저장됐습니다. 남은 보유 항목을 다시 저장해 주세요.'
        : '자산 추가에 실패했습니다. 다시 시도해 주세요.');
    } finally {
      setIsSubmitting(false);
    }
  };

  if (!isOpen) {
    return null;
  }

  const stockSearchState: StockSearchState = {
    searchQuery: stockSearch.query,
    setSearchQuery: stockSearch.setQuery,
    searchResults: isGoldEtf ? stockSearch.results.filter(item => isGoldRelatedStockName(item.name)) : stockSearch.results,
    isSearching: stockSearch.searching,
    selectedStock,
    selectStock: stockSearch.select,
    quantity,
    setQuantityInput: (value) =>
      setQuantity(
        selectedStock?.instrumentType === 'fund'
          ? sanitizeDecimalInput(value)
          : sanitizeNumericInput(value)
      ),
    avgPrice,
    setAvgPriceInput: (value) =>
      setAvgPrice(
        selectedStock?.instrumentType === 'fund'
          ? sanitizeDecimalInput(value)
          : sanitizeNumericInput(value)
      ),
    currentPrice,
    currentPriceInfo,
    isLoadingPrice: stockSearch.loadingQuote,
    isAddingHolding: false,
  };

  const cryptoSearchState: CryptoSearchState = {
    searchQuery: cryptoSearch.query,
    setSearchQuery: cryptoSearch.setQuery,
    searchResults: cryptoSearch.results,
    isSearching: cryptoSearch.searching,
    selectedCoin,
    selectCoin: cryptoSearch.select,
    quantity: coinQuantity,
    setQuantityInput: (value) => setCoinQuantity(sanitizeDecimalInput(value)),
    avgPrice: coinAvgPrice,
    setAvgPriceInput: (value) => setCoinAvgPrice(sanitizeNumericInput(value)),
    currentPrice: coinCurrentPrice,
    isLoadingPrice: cryptoSearch.loadingQuote,
    isAddingHolding: false,
  };

  const pendingStockTotal = pendingHoldings.reduce((sum, holding) => {
    return sum + calculateHoldingValue(holding);
  }, 0);

  const pendingCryptoTotal = pendingCryptoHoldings.reduce((sum, holding) => {
    return sum + calculateHoldingValue(holding);
  }, 0);
  const stockPendingWrapperClass = isGoldEtf
    ? 'space-y-2 rounded-xl border border-amber-100 bg-amber-50/70 p-3'
    : 'space-y-2 rounded-xl border border-blue-100 bg-blue-50/70 p-3';
  const stockPendingTitleClass = isGoldEtf ? 'text-amber-800' : 'text-slate-700';

  return (
    <ModalOverlay onClose={isSubmitting ? undefined : onClose}>
      <div className="flex max-h-[calc(100dvh-2rem)] w-full max-w-md flex-col overflow-hidden rounded-2xl bg-white shadow-xl sm:max-h-[90vh]">
        <div className="flex shrink-0 items-center justify-between px-5 pb-4 pt-5 sm:px-6 sm:pt-6">
          <h2 className="text-xl font-bold text-slate-800">자산 추가</h2>
          <button
            disabled={isSubmitting}
            onClick={onClose}
            className="rounded-lg p-2 transition-colors hover:bg-slate-100"
          >
            <X className="h-5 w-5 text-slate-500" />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pb-5 sm:px-6 sm:pb-6">
          <fieldset disabled={isSubmitting || (Boolean(accountRequest) && !createdAssetId)} className="space-y-4">
          <fieldset disabled={Boolean(createdAssetId)} className="space-y-4">
          <div>
            <label className="mb-2 block text-sm font-medium text-slate-700">유형</label>
            <AssetTypeGrid value={type} onChange={setType} />
          </div>

          {ASSET_TYPE_CONFIG[type].subTypes.length > 0 && (
            <div>
              <label className="mb-2 block text-sm font-medium text-slate-700">세부 유형</label>
              <div data-pwa-draft-value={subType} className="flex flex-wrap gap-2">
                {ASSET_TYPE_CONFIG[type].subTypes.map((option) => (
                  <button
                    key={option}
                    type="button"
                    onClick={() => setSubType(option)}
                    className={`rounded-full px-3 py-1.5 text-sm transition-all ${
                      subType === option
                        ? 'bg-slate-800 text-white'
                        : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                    }`}
                  >
                    {option}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div>
            <label className="mb-2 block text-sm font-medium text-slate-700">소유자</label>
            <div data-pwa-draft-value={ownerKey} className="flex flex-wrap gap-2">
              {ownerOptions.map((ownerOption) => (
                <button
                  key={ownerOption.key}
                  type="button"
                  onClick={() => setOwnerKey(ownerOption.key)}
                  className={`rounded-full px-3 py-1.5 text-sm transition-all ${
                    ownerKey === ownerOption.key
                      ? 'bg-blue-500 text-white'
                      : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                  }`}
                >
                  {ownerOption.label}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="mb-1 block text-sm font-medium text-slate-700">계좌명</label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={PLACEHOLDERS[type]}
              className="w-full rounded-lg border border-slate-300 px-4 py-2 focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
          </div>

          {isPhysicalGold && (
            <>
              <PhysicalGoldFields
                quantityValue={goldQuantity}
                onQuantityChange={(value) => setGoldQuantity(sanitizeDecimalInput(value))}
                goldPrice={goldPrice}
                isLoadingPrice={isLoadingGoldPrice}
                onRefreshPrice={() => setGoldPriceRequest((request) => request + 1)}
              />
              <div>
                <p className="text-sm font-medium text-slate-700">평가 금액</p>
                <p className="mt-1 font-semibold text-slate-800" aria-label="평가 금액">
                  {canSubmitGold ? `${goldValue.toLocaleString()}원` : '—'}
                </p>
                <p className="mt-1 text-xs text-slate-500">보유량 × 현재 금 시세로 계산합니다.</p>
              </div>
            </>
          )}

          {!isStockLikeAsset && type !== 'crypto' && !isPhysicalGold && (
            <div>
              <label className="mb-1 block text-sm font-medium text-slate-700">현재 금액</label>
              <div className="relative">
                <FormattedIntegerInput
                  value={balance}
                  onValueChange={setBalance}
                  placeholder="0"
                  className="w-full rounded-lg border border-slate-300 px-4 py-2 pr-8 focus:outline-none focus:ring-2 focus:ring-blue-500"
                />
                <span className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400">원</span>
              </div>
            </div>
          )}

          {isSavingsInstallment && (
            <SavingsRecurringFields
              amountValue={recurringContributionAmount}
              dayValue={recurringContributionDay}
              onAmountChange={setRecurringContributionAmount}
              onDayChange={setRecurringContributionDay}
            />
          )}

          {isLoanAsset && (
            <LoanRepaymentFields
              balanceValue={balance}
              interestRateValue={loanInterestRate}
              repaymentMethodValue={loanRepaymentMethod}
              monthlyPaymentValue={loanMonthlyPaymentAmount}
              paymentDayValue={loanPaymentDay}
              onInterestRateChange={setLoanInterestRate}
              onRepaymentMethodChange={setLoanRepaymentMethod}
              onMonthlyPaymentChange={setLoanMonthlyPaymentAmount}
              onPaymentDayChange={setLoanPaymentDay}
            />
          )}

          </fieldset>

          {isStockLikeAsset && (
            <>
              {!createdAssetId && <StockSearchForm
                theme={isGoldEtf ? 'amber' : 'blue'}
                searchLabel={isGoldEtf ? 'ETF 검색' : '종목 검색'}
                searchPlaceholder={isGoldEtf ? 'ETF명 입력' : '종목명 입력'}
                addButtonLabel={isGoldEtf ? 'ETF 추가' : '종목 추가'}
                state={stockSearchState}
                onAdd={handleAddPendingHolding}
              />}

              {pendingHoldings.length > 0 && (
                <div className={stockPendingWrapperClass}>
                  <div className="flex items-center justify-between">
                    <p className={`text-sm font-medium ${stockPendingTitleClass}`}>
                      추가할 {isGoldEtf ? 'ETF' : '종목'}
                    </p>
                    <p className="text-xs text-slate-500">
                      예상 평가금액 {pendingStockTotal.toLocaleString()}원
                    </p>
                  </div>
                  {pendingHoldings.map((holding, index) => {
                    const holdingValue = calculateHoldingValue(holding);
                    const isFund = holding.instrumentType === 'fund';

                    return (
                      <div
                        key={`${holding.stockCode}-${index}`}
                        className="flex items-center justify-between rounded-lg border border-slate-100 bg-white px-3 py-2"
                      >
                        <div className="min-w-0">
                          <p className="truncate text-sm font-medium text-slate-800">
                            {holding.stockName}
                          </p>
                          <p className="text-xs text-slate-500">
                            {holding.quantity.toLocaleString('ko-KR', { maximumFractionDigits: 4 })}
                            {isFund ? '좌' : '주'}
                            {holding.avgPrice
                              ? ` · ${isFund ? '매입 기준가' : '평단'} ${holding.avgPrice.toLocaleString('ko-KR', { maximumFractionDigits: 4 })}원`
                              : ''}
                            {holdingValue > 0 ? ` · ${holdingValue.toLocaleString()}원` : ''}
                          </p>
                        </div>
                        <button
                          type="button"
                          aria-label={holding.stockName + ' 제외'}
                          onClick={() => handleRemovePendingHolding(index)}
                          className="rounded-lg p-1.5 text-slate-400 transition-colors hover:bg-red-50 hover:text-red-500"
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}

          {type === 'crypto' && (
            <>
              {!createdAssetId && <CryptoSearchForm
                state={cryptoSearchState}
                onAdd={handleAddPendingCryptoHolding}
              />}

              {pendingCryptoHoldings.length > 0 && (
                <div className="space-y-2 rounded-xl border border-orange-100 bg-orange-50/70 p-3">
                  <div className="flex items-center justify-between">
                    <p className="text-sm font-medium text-orange-800">추가할 코인</p>
                    <p className="text-xs text-slate-500">
                      예상 평가금액 {Math.round(pendingCryptoTotal).toLocaleString()}원
                    </p>
                  </div>
                  {pendingCryptoHoldings.map((holding, index) => {
                    const holdingValue = calculateHoldingValue(holding);

                    return (
                      <div
                        key={`${holding.marketCode}-${index}`}
                        className="flex items-center justify-between rounded-lg border border-slate-100 bg-white px-3 py-2"
                      >
                        <div className="min-w-0">
                          <p className="truncate text-sm font-medium text-slate-800">
                            {holding.coinName}
                          </p>
                          <p className="text-xs text-slate-500">
                            {holding.quantity.toLocaleString('ko-KR', {
                              minimumFractionDigits: 0,
                              maximumFractionDigits: 8,
                            })}
                            {holding.avgPrice ? ` · 평단 ${holding.avgPrice.toLocaleString()}원` : ''}
                            {holdingValue > 0 ? ` · ${Math.round(holdingValue).toLocaleString()}원` : ''}
                          </p>
                          <p className="mt-0.5 text-[11px] text-slate-400">{holding.marketCode}</p>
                        </div>
                        <button
                          type="button"
                          aria-label={holding.coinName + ' 제외'}
                          onClick={() => handleRemovePendingCryptoHolding(index)}
                          className="rounded-lg p-1.5 text-slate-400 transition-colors hover:bg-red-50 hover:text-red-500"
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}

          {!createdAssetId && <AssetMemoField value={memo} onChange={setMemo} />}
          </fieldset>
        </div>

        <div className="flex shrink-0 gap-3 border-t border-slate-100 px-5 py-4 sm:px-6 sm:py-5">
          <button
            disabled={isSubmitting}
            onClick={onClose}
            className="flex-1 rounded-lg border border-slate-300 px-4 py-2 text-slate-600 transition-colors hover:bg-slate-50"
          >
            취소
          </button>
          <button
            onClick={handleSubmit}
            disabled={isSubmitting || !name.trim() || (isPhysicalGold && !canSubmitGold)}
            className="flex-1 rounded-lg bg-blue-500 px-4 py-2 text-white transition-colors hover:bg-blue-600 disabled:cursor-not-allowed disabled:bg-slate-300"
          >
            {isSubmitting ? '추가 중..' : createdAssetId ? (remainingPositions.length ? '남은 항목 저장' : '완료') : '추가'}
          </button>
        </div>
      </div>
    </ModalOverlay>
  );
}
