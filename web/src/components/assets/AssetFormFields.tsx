'use client';

import { changeNumericDraft } from '@/lib/utils/decimalInput';
import { getGoldPricePerDon, type GoldPriceData } from '@/lib/utils/useGoldHolding';
import { calculateExpectedLoanPrincipalPayment } from '@/lib/assets/assetMath';
import {
  AssetType,
  ASSET_TYPE_CONFIG,
  LOAN_REPAYMENT_METHODS,
  LoanRepaymentMethod,
} from '@/types/asset';
import { AssetIcon } from './assetIcons';
import FormattedIntegerInput from '@/components/common/FormattedIntegerInput';
import { CalendarDays, Coins, Landmark, NotebookPen, Percent, WalletMinimal, type LucideIcon } from 'lucide-react';
import './asset-form.css';

export function AssetEntry({ icon: Icon, label, unit, optional, children }: {
  icon: LucideIcon;
  label: string;
  unit?: string;
  optional?: boolean;
  children: React.ReactNode;
}) {
  return (
    <label className="asset-entry">
      <span className="asset-caption"><Icon aria-hidden="true" />
        <span>{label}{optional && <small>(선택)</small>}</span>
      </span>
      {children}
      {unit && <span className="text-sm text-slate-500">{unit}</span>}
    </label>
  );
}

export function AssetBalanceField({ label, value, onChange }: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <AssetEntry icon={WalletMinimal} label={label} unit="원">
      <FormattedIntegerInput value={value} onValueChange={onChange} placeholder="0" className="asset-balance" />
    </AssetEntry>
  );
}

interface AssetTypeGridProps {
  value: AssetType;
  onChange: (type: AssetType) => void;
  disabled?: boolean;
  selectedColor?: string;
}

export function AssetTypeGrid({
  value,
  onChange,
  disabled = false,
  selectedColor,
}: AssetTypeGridProps) {
  return (
    <div data-pwa-draft-value={value} className={disabled ? undefined : "grid grid-cols-3 gap-1 pb-3 sm:grid-cols-6"}>
      {(Object.keys(ASSET_TYPE_CONFIG) as AssetType[]).map((type) => {
        const config = ASSET_TYPE_CONFIG[type];
        const isSelected = value === type;
        if (disabled && !isSelected) return null;

        return (
          <button
            key={type}
            type="button"
            onClick={() => onChange(type)}
            disabled={disabled}
            aria-pressed={isSelected}
            className={`flex items-center justify-center rounded-xl border border-transparent transition-colors ${
              disabled ? 'cursor-default gap-1.5 px-3 py-1.5' : 'min-h-16 flex-col gap-1 py-1.5 [@media(hover:hover)]:hover:bg-slate-50'
            }`}
            style={
              isSelected
                ? {
                    borderColor: config.color,
                    backgroundColor: `${config.color}12`,
                  }
                : undefined
            }
          >
            <AssetIcon type={type} color={isSelected ? selectedColor : undefined} size={disabled ? 22 : 28} />
            <span className={`whitespace-nowrap text-[13px] ${isSelected ? 'font-bold text-[#192635]' : 'font-medium text-slate-600'}`}>
              {config.label}
            </span>
          </button>
        );
      })}
    </div>
  );
}

interface StockInitialInvestmentFieldProps {
  value: string;
  onChange: (value: string) => void;
}

export function StockInitialInvestmentField({ value, onChange }: StockInitialInvestmentFieldProps) {
  return (
    <div>
      <AssetEntry icon={Landmark} label="투자원금" unit="원" optional>
        <FormattedIntegerInput value={value} onValueChange={onChange} placeholder="0" />
      </AssetEntry>
      <p className="my-2 text-xs text-slate-500">계좌 전체 수익률을 계산할 때 사용합니다.</p>
    </div>
  );
}

interface SavingsRecurringFieldsProps {
  amountValue: string;
  dayValue: string;
  onAmountChange: (value: string) => void;
  onDayChange: (value: string) => void;
}

export function SavingsRecurringFields({
  amountValue,
  dayValue,
  onAmountChange,
  onDayChange,
}: SavingsRecurringFieldsProps) {
  return (
    <>
      <AssetEntry icon={WalletMinimal} label="월 납입금" unit="원" optional>
        <FormattedIntegerInput value={amountValue} onValueChange={onAmountChange} placeholder="0" />
      </AssetEntry>
      <AssetEntry icon={CalendarDays} label="납입일" unit="일" optional>
        <input
          type="text"
          inputMode="numeric"
          value={dayValue}
          onChange={(e) => /^\d{0,2}$/.test(e.target.value) && onDayChange(e.target.value)}
          placeholder="예: 25"
        />
      </AssetEntry>
    </>
  );
}

interface LoanRepaymentFieldsProps {
  balanceValue: string;
  interestRateValue: string;
  repaymentMethodValue: LoanRepaymentMethod | '';
  monthlyPaymentValue: string;
  paymentDayValue: string;
  onInterestRateChange: (value: string) => void;
  onRepaymentMethodChange: (value: LoanRepaymentMethod) => void;
  onMonthlyPaymentChange: (value: string) => void;
  onPaymentDayChange: (value: string) => void;
}

export function LoanRepaymentFields({
  balanceValue,
  interestRateValue,
  repaymentMethodValue,
  monthlyPaymentValue,
  paymentDayValue,
  onInterestRateChange,
  onRepaymentMethodChange,
  onMonthlyPaymentChange,
  onPaymentDayChange,
}: LoanRepaymentFieldsProps) {
  const parsedBalance = parseInt(balanceValue, 10) || 0;
  const parsedInterestRate = Number(interestRateValue);
  const invalidRate = !Number.isFinite(parsedInterestRate);
  const parsedMonthlyPayment = parseInt(monthlyPaymentValue, 10) || 0;
  const isScheduledLoan =
    repaymentMethodValue === '원리금균등상환' || repaymentMethodValue === '원금균등상환';
  const isAmortizedLoan = repaymentMethodValue === '원리금균등상환';
  const isPrincipalEqualLoan = repaymentMethodValue === '원금균등상환';
  const predictedPrincipalPayment = calculateExpectedLoanPrincipalPayment({
    type: 'loan',
    currentBalance: parsedBalance,
    loanInterestRate: parsedInterestRate,
    loanMonthlyPaymentAmount: parsedMonthlyPayment,
    loanRepaymentMethod: repaymentMethodValue || undefined,
  });

  return (
    <div>
      <AssetEntry icon={Percent} label="금리" unit="%" optional>
        <input
          type="text"
          inputMode="decimal"
          value={interestRateValue}
          aria-invalid={invalidRate}
          onChange={(e) => changeNumericDraft(e.target.value, onInterestRateChange, true)}
          placeholder="예: 3.8"
        />
      </AssetEntry>

      <div className="border-b border-slate-100 py-3">
        <p className="mb-2 text-sm font-medium text-slate-600">상환방식</p>
        <div className="flex flex-wrap gap-2" data-pwa-draft-value={repaymentMethodValue}>
          {LOAN_REPAYMENT_METHODS.map((method) => (
            <button
              key={method}
              type="button"
              aria-pressed={repaymentMethodValue === method}
              onClick={() => onRepaymentMethodChange(method)}
              className={`min-h-10 rounded-lg px-2.5 py-1.5 text-[13px] transition-colors ${
                repaymentMethodValue === method
                  ? 'bg-emerald-800 text-white'
                  : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
              }`}
            >
              {method}
            </button>
          ))}
        </div>
      </div>

      {isScheduledLoan && (
        <>
          <AssetEntry icon={WalletMinimal} label={isAmortizedLoan ? '매달 내는 원리금' : '매달 상환 원금'} unit="원" optional>
            <FormattedIntegerInput value={monthlyPaymentValue} onValueChange={onMonthlyPaymentChange} placeholder="0" />
          </AssetEntry>
          <AssetEntry icon={CalendarDays} label="상환일" unit="일" optional>
            <input
              type="text"
              inputMode="numeric"
              value={paymentDayValue}
              onChange={(e) => /^\d{0,2}$/.test(e.target.value) && onPaymentDayChange(e.target.value)}
              placeholder="예: 25"
            />
          </AssetEntry>

          <div className="my-2 rounded-lg bg-slate-50 px-3 py-2">
            <p className="text-xs text-slate-500">예상 월 원금 감소액</p>
            <p className="mt-1 text-sm font-semibold text-red-500">
              {invalidRate ? '—' : `${predictedPrincipalPayment.toLocaleString()}원`}
            </p>
            <p className="mt-1 text-[11px] text-slate-400">
              {isPrincipalEqualLoan
                ? '금리가 입력된 경우에만 입력한 원금만큼 자동 상환됩니다.'
                : '금리가 입력된 경우에만 자동 상환이 적용됩니다.'}
            </p>
          </div>
        </>
      )}
    </div>
  );
}

interface PhysicalGoldFieldsProps {
  quantityValue: string;
  onQuantityChange: (value: string) => void;
  goldPrice: GoldPriceData | null;
  isLoadingPrice: boolean;
  onRefreshPrice: () => void;
}

export function PhysicalGoldFields({
  quantityValue,
  onQuantityChange,
  goldPrice,
  isLoadingPrice,
  onRefreshPrice,
}: PhysicalGoldFieldsProps) {
  return (
    <div className="pb-2">
      <div className="flex items-center justify-between">
        <label className="block text-sm font-medium text-slate-700">현재 금 시세 (1돈)</label>
        <button
          type="button"
          onClick={onRefreshPrice}
          disabled={isLoadingPrice}
          className="min-h-11 rounded-lg px-2 py-1 text-xs font-medium text-amber-800 transition-colors hover:bg-amber-100"
        >
          {isLoadingPrice ? '불러오는 중...' : '새로고침'}
        </button>
      </div>

      {goldPrice ? (
        <div className="flex flex-wrap items-center justify-between gap-x-2 rounded-lg bg-amber-50 px-3 py-2">
          <p className="text-xs text-slate-500">KRX 금시장 기준가</p>
          <p className="mt-1 text-sm font-semibold text-amber-600">
            {Math.round(getGoldPricePerDon(goldPrice)).toLocaleString()}원
          </p>
        </div>
      ) : (
        <p className="text-sm text-amber-700">
          {isLoadingPrice ? '현재 시세를 불러오는 중입니다.' : '현재 시세를 불러오지 못했습니다. 새로고침해 주세요.'}
        </p>
      )}

      <AssetEntry icon={Coins} label="보유량" unit="돈">
        <input
          type="text"
          inputMode="decimal"
          aria-label="보유량 (돈)"
          value={quantityValue}
          onChange={(e) => changeNumericDraft(e.target.value, onQuantityChange, true)}
          placeholder="0"
        />
      </AssetEntry>
    </div>
  );
}

interface AssetMemoFieldProps {
  value: string;
  onChange: (value: string) => void;
}

export function AssetMemoField({ value, onChange }: AssetMemoFieldProps) {
  return (
    <AssetEntry icon={NotebookPen} label="메모" optional>
      <input type="text" value={value} onChange={(e) => onChange(e.target.value)} placeholder="메모 입력" />
    </AssetEntry>
  );
}
