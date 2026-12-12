import { useId } from 'react';
import { CalendarDays, ChevronDown, NotebookPen, Store } from 'lucide-react';
import AmountInput from '@/components/common/AmountInput';
import CategorySelector from '@/components/common/CategorySelector';
import MonthlySplitAmountControl from '@/components/expense/MonthlySplitAmountControl';
import ExpenseTagInput from '@/components/expense/ExpenseTagInput';

interface MonthlySplitControlProps {
  enabled: boolean;
  showSplitInput: boolean;
  splitMonthsInput: string;
  splitMonthsError: boolean;
  onToggle: () => void;
  onSplitMonthsInputChange: (rawValue: string) => void;
}

interface ExpenseFormFieldsProps {
  merchant: string;
  onMerchantChange: (value: string) => void;
  amount: string;
  onAmountChange: (value: string) => void;
  category: string;
  onCategoryChange: (value: string) => void;
  memo: string;
  onMemoChange: (value: string) => void;
  tags?: string[];
  onTagsChange?: (tags: string[]) => void;
  tagInput?: string;
  onTagInputChange?: (value: string) => void;
  availableTags?: string[];
  monthlySplit: MonthlySplitControlProps;
  date?: string;
  onDateChange?: (value: string) => void;
  showDateField?: boolean;
  categoryLoading?: boolean;
  merchantLabel?: string;
  merchantPlaceholder?: string;
  memoLabel?: string;
  memoPlaceholder?: string;
  textInputPaddingClassName?: string;
  amountInputClassName?: string;
  inlineLabels?: boolean;
  showMerchantField?: boolean;
  showCategoryField?: boolean;
}

function ExpenseDateDisplay({ value }: { value: string }) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const weekday = date.getUTCDay();
  const color = weekday === 0 ? 'text-rose-600' : weekday === 6 ? 'text-blue-600' : 'text-slate-500';

  return (
    <span aria-hidden="true" className="expense-date-display">
      {date.getUTCFullYear()}년 {date.getUTCMonth() + 1}월 {date.getUTCDate()}일{' '}
      <span className={color}>({'일월화수목금토'[weekday]})</span>
    </span>
  );
}

export default function ExpenseFormFields({
  merchant,
  onMerchantChange,
  amount,
  onAmountChange,
  category,
  onCategoryChange,
  memo,
  onMemoChange,
  tags = [],
  onTagsChange,
  tagInput = '',
  onTagInputChange,
  availableTags,
  monthlySplit,
  date,
  onDateChange,
  showDateField = false,
  categoryLoading,
  merchantLabel = '가맹점명',
  merchantPlaceholder,
  memoLabel = '메모 (선택)',
  memoPlaceholder,
  textInputPaddingClassName = 'px-3',
  amountInputClassName,
  inlineLabels = false,
  showMerchantField = true,
  showCategoryField = true,
}: ExpenseFormFieldsProps) {
  const id = useId();
  const textInputClassName = `w-full ${textInputPaddingClassName} py-2 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500`;
  const dateInputClassName = `w-full ${textInputPaddingClassName} py-2 pr-12 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 appearance-none [&::-webkit-calendar-picker-indicator]:absolute [&::-webkit-calendar-picker-indicator]:right-0 [&::-webkit-calendar-picker-indicator]:h-full [&::-webkit-calendar-picker-indicator]:w-12 [&::-webkit-calendar-picker-indicator]:cursor-pointer [&::-webkit-calendar-picker-indicator]:opacity-0`;

  return (
    <div className={inlineLabels ? 'expense-form-fields' : 'space-y-4'}>
      {showMerchantField && (
        <div className="expense-row">
          <label htmlFor={`${id}-merchant`} className="mb-1 block text-sm font-medium text-slate-700">
            {inlineLabels && <Store aria-hidden="true" />}
            {merchantLabel}
          </label>
          <input
            id={`${id}-merchant`}
            type="text"
            value={merchant}
            onChange={(event) => onMerchantChange(event.target.value)}
            placeholder={merchantPlaceholder}
            className={textInputClassName}
          />
        </div>
      )}

      <div className="expense-row">
        <label htmlFor={`${id}-amount`} className="mb-1 block text-sm font-medium text-slate-700">
          {inlineLabels && (
            <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="9.6" />
              <path d="M6.7 8.5 9 16l3-7 3 7 2.3-7.5M6 12h2.1m7.8 0H18" />
            </svg>
          )}
          금액
        </label>
        <MonthlySplitAmountControl
          enabled={monthlySplit.enabled}
          showButtonLabel={inlineLabels}
          amountField={(
            <AmountInput
              id={`${id}-amount`}
              value={amount}
              onChange={onAmountChange}
              className={amountInputClassName}
              formatOnBlur={inlineLabels}
            />
          )}
          amountForPreview={amount ? Number.parseInt(amount, 10) : undefined}
          showSplitInput={monthlySplit.showSplitInput}
          splitMonthsInput={monthlySplit.splitMonthsInput}
          splitMonthsError={monthlySplit.splitMonthsError}
          onToggle={monthlySplit.onToggle}
          onSplitMonthsInputChange={monthlySplit.onSplitMonthsInputChange}
        />
      </div>

      {showCategoryField && (
        <div className="expense-categories">
          <label className="mb-1 block text-sm font-medium text-slate-700">카테고리</label>
          <CategorySelector
            value={category}
            onChange={onCategoryChange}
            isLoading={categoryLoading}
          />
        </div>
      )}

      {showDateField && date !== undefined && onDateChange && (
        <div className="expense-row">
          <label htmlFor={`${id}-date`} className="mb-1 block text-sm font-medium text-slate-700">
            {inlineLabels && <CalendarDays aria-hidden="true" />}
            날짜
          </label>
          <div className={inlineLabels ? 'relative expense-date' : 'relative'}>
            <input
              id={`${id}-date`}
              type="date"
              value={date}
              onChange={(event) => onDateChange(event.target.value)}
              className={dateInputClassName}
            />
            {inlineLabels && <ExpenseDateDisplay value={date} />}
            <ChevronDown className="pointer-events-none absolute right-4 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          </div>
        </div>
      )}

      <div className="expense-row">
        <label htmlFor={`${id}-memo`} className="mb-1 block text-sm font-medium text-slate-700">
          {inlineLabels && <NotebookPen aria-hidden="true" />}
          {memoLabel}
        </label>
        <input
          id={`${id}-memo`}
          type="text"
          value={memo}
          onChange={(event) => onMemoChange(event.target.value)}
          placeholder={memoPlaceholder}
          className={textInputClassName}
        />
      </div>
      {onTagsChange && onTagInputChange && (
        <ExpenseTagInput
          inlineLabel={inlineLabels}
          tags={tags}
          onChange={onTagsChange}
          inputValue={tagInput}
          onInputChange={onTagInputChange}
          availableTags={availableTags}
        />
      )}
    </div>
  );
}
