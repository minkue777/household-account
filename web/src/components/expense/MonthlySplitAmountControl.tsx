import { ReactNode } from 'react';
import { parseValidSplitMonths, splitMonthsMinMessage } from '@/lib/utils/splitMonths';

interface MonthlySplitAmountControlProps {
  enabled: boolean;
  amountField: ReactNode;
  amountForPreview?: number;
  showSplitInput: boolean;
  splitMonthsInput: string;
  splitMonthsError: boolean;
  onToggle: () => void;
  onSplitMonthsInputChange: (rawValue: string) => void;
}

export default function MonthlySplitAmountControl({
  enabled,
  amountField,
  amountForPreview,
  showSplitInput,
  splitMonthsInput,
  splitMonthsError,
  onToggle,
  onSplitMonthsInputChange,
}: MonthlySplitAmountControlProps) {
  const monthsForPreview = parseValidSplitMonths(splitMonthsInput);

  return (
    <>
      <div className="expense-amount-line flex min-w-0 gap-2">
        <div className="min-w-0 flex-1">{amountField}</div>
        {enabled && (
          <button
            type="button"
            onClick={onToggle}
            aria-expanded={showSplitInput}
            className="rounded-lg transition-colors"
            title="월별 분할"
          >
            월별 분할
          </button>
        )}
      </div>

      {enabled && showSplitInput && (
        <div className="expense-monthly-split col-span-full mb-3 mt-1 min-w-0 rounded-xl bg-slate-50 px-3 py-2">
          <div className={`flex flex-wrap items-center gap-x-2 gap-y-1 ${splitMonthsError ? 'animate-shake' : ''}`}>
            <span className="text-sm font-medium text-slate-600">분할 기간</span>
            <input
              aria-label="분할 개월 수"
              aria-invalid={splitMonthsError}
              type="number"
              min="2"
              max="24"
              step="1"
              inputMode="numeric"
              pattern="[0-9]*"
              value={splitMonthsInput}
              onChange={(e) => onSplitMonthsInputChange(e.target.value)}
              className={`min-h-11 w-14 rounded-lg border bg-white text-center text-base font-semibold focus:outline-none focus:ring-2 ${
                splitMonthsError
                  ? 'border-red-400 focus:ring-red-400'
                  : 'border-slate-300 focus:ring-rose-700'
              }`}
            />
            <span className="text-sm text-slate-600">개월</span>
            {amountForPreview !== undefined && monthsForPreview !== null && (
              <span className="ml-auto text-right text-sm font-semibold tracking-tight text-rose-800 [overflow-wrap:anywhere]">
                월 {Math.floor(amountForPreview / monthsForPreview).toLocaleString()}원
              </span>
            )}
          </div>

          {splitMonthsError && (
            <p role="alert" className="mt-1 text-xs text-red-700">{splitMonthsMinMessage}</p>
          )}
        </div>
      )}
    </>
  );
}
