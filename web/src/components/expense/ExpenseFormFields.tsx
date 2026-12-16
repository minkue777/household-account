import { useId } from 'react';
import { CalendarDays, ChevronDown, NotebookPen, Store, Wallet } from 'lucide-react';
import type { TransactionType } from '@/types/expense';
import AmountInput from '@/components/common/AmountInput';
import CategorySelector from '@/components/common/CategorySelector';
import MonthlySplitAmountControl from '@/components/expense/MonthlySplitAmountControl';
import ExpenseTagInput from '@/components/expense/ExpenseTagInput';
import { parsePositiveExpenseAmount } from '@/lib/utils/expenseForm';

interface MonthlySplitControlProps {
  enabled: boolean;
  saveBeforeSplit?: boolean;
  showSplitInput: boolean;
  splitMonthsInput: string;
  splitMonthsError: boolean;
  onToggle: () => void;
  onSplitMonthsInputChange: (rawValue: string) => void;
}

interface ExpenseFormFieldsProps {
  transactionType: TransactionType;
  merchant: string;
  onMerchantChange: (value: string) => void;
  amount: string;
  onAmountChange: (value: string) => void;
  category: string;
  onCategoryChange: (value: string) => void;
  memo: string;
  onMemoChange: (value: string) => void;
  tags: string[];
  onTagsChange: (tags: string[]) => void;
  tagInput: string;
  onTagInputChange: (value: string) => void;
  availableTags?: string[];
  monthlySplit: MonthlySplitControlProps;
  date: string;
  onDateChange: (value: string) => void;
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
  transactionType,
  merchant,
  onMerchantChange,
  amount,
  onAmountChange,
  category,
  onCategoryChange,
  memo,
  onMemoChange,
  tags,
  onTagsChange,
  tagInput,
  onTagInputChange,
  availableTags,
  monthlySplit,
  date,
  onDateChange,
}: ExpenseFormFieldsProps) {
  const id = useId();
  const isIncome = transactionType === 'income';
  const parsedAmount = parsePositiveExpenseAmount(amount);
  const amountField = <AmountInput id={`${id}-amount`} value={amount} onChange={onAmountChange} formatOnBlur />;

  return (
    <div className="expense-form-fields">
      <div className="expense-row">
        <label htmlFor={`${id}-merchant`}>
          {isIncome ? <Wallet aria-hidden /> : <Store aria-hidden />}
          {isIncome ? '항목' : '가맹점명'}
        </label>
        <input
          id={`${id}-merchant`}
          type="text"
          value={isIncome ? memo : merchant}
          onChange={(event) => isIncome ? onMemoChange(event.target.value) : onMerchantChange(event.target.value)}
          placeholder={isIncome ? '항목을 입력하세요' : '가맹점명을 입력하세요'}
        />
      </div>

      <div className="expense-row">
        <label htmlFor={`${id}-amount`}>
          <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="9.6" />
            <path d="M6.7 8.5 9 16l3-7 3 7 2.3-7.5M6 12h2.1m7.8 0H18" />
          </svg>
          금액
        </label>
        {isIncome ? amountField : (
          <MonthlySplitAmountControl
            {...monthlySplit}
            amountField={amountField}
            amountForPreview={parsedAmount ?? undefined}
          />
        )}
      </div>
      {amount && parsedAmount === null && (
        <p role="alert" className="mt-2 text-sm text-red-700">금액은 1원 이상의 정수로 입력해 주세요.</p>
      )}
      {monthlySplit.saveBeforeSplit && (
        <p role="status" className="mt-2 text-sm text-rose-800">
          변경 내용을 먼저 저장한 뒤 월별 분할을 다시 선택해 주세요.
        </p>
      )}

      {!isIncome && (
        <div className="expense-categories" role="group" aria-labelledby={`${id}-categories`}>
          <h4 id={`${id}-categories`} className="mb-2.5 text-sm font-semibold text-slate-600">카테고리</h4>
          <CategorySelector value={category} onChange={onCategoryChange} />
        </div>
      )}

      <div className="expense-row">
        <label htmlFor={`${id}-date`}>
          <CalendarDays aria-hidden="true" />
          날짜
        </label>
        <div className="relative expense-date">
          <input
            id={`${id}-date`}
            type="date"
            required
            value={date}
            onChange={(event) => onDateChange(event.target.value)}
            className="w-full appearance-none [&::-webkit-calendar-picker-indicator]:absolute [&::-webkit-calendar-picker-indicator]:h-full [&::-webkit-calendar-picker-indicator]:cursor-pointer [&::-webkit-calendar-picker-indicator]:opacity-0"
          />
          <ExpenseDateDisplay value={date} />
          <ChevronDown aria-hidden className="pointer-events-none absolute top-1/2 h-4 w-4 -translate-y-1/2" />
        </div>
      </div>
      {!date && <p role="alert" className="mt-2 text-sm text-red-700">날짜를 선택해 주세요.</p>}

      {!isIncome && (
        <>
          <div className="expense-row">
            <label htmlFor={`${id}-memo`}>
              <NotebookPen aria-hidden="true" />
              메모
            </label>
            <input
              id={`${id}-memo`}
              type="text"
              value={memo}
              onChange={(event) => onMemoChange(event.target.value)}
              placeholder="메모를 입력하세요"
            />
          </div>
          <ExpenseTagInput
            tags={tags}
            onChange={onTagsChange}
            inputValue={tagInput}
            onInputChange={onTagInputChange}
            availableTags={availableTags}
          />
        </>
      )}
    </div>
  );
}
