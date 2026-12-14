'use client';

import { useRef, useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import AmountInput from '@/components/common/AmountInput';
import ModalOverlay from '@/components/common/ModalOverlay';
import { useCategoryContext } from '@/contexts/CategoryContext';
import { TransactionType } from '@/types/expense';
import { useMonthlySplitInput } from '@/lib/utils/useMonthlySplitInput';
import { useExpenseFormState, type ExpenseFormStateSnapshot } from '@/lib/utils/useExpenseFormState';
import { isCommandUpdateRequired } from '@/platform/functions-api/commandUpdateRequired';
import {
  isExpenseSubmitEnabled,
  parsePositiveExpenseAmount,
  resolveDefaultCategoryKey,
  toOptionalMemo,
  trimExpenseMerchant,
} from '@/lib/utils/expenseForm';
import { getTodayLocalDate } from '@/lib/utils/date';
import ExpenseActionButtons from '@/components/expense/ExpenseActionButtons';
import ExpenseDialog from './ExpenseDialog';
import ExpenseFormFields from '@/components/expense/ExpenseFormFields';
import { useAppDialog } from '@/contexts/AppDialogContext';
import { validateExpenseTags } from '@/lib/utils/expenseTags';

export type AddExpenseDraft = ExpenseFormStateSnapshot & { splitMonths?: string };

interface AddExpenseModalProps {
  isOpen: boolean;
  initialDraft?: AddExpenseDraft;
  onUpdateRequired?: (draft: AddExpenseDraft) => void;
  onClose: () => void;
  onAdd: (
    merchant: string,
    amount: number,
    category: string,
    date: string,
    memo?: string,
    splitMonths?: number,
    tags?: string[]
  ) => Promise<void> | void;
  selectedDate?: string | null;
  transactionType: TransactionType;
  availableTags?: string[];
}

export default function AddExpenseModal(props: AddExpenseModalProps) {
  return props.isOpen ? <AddExpenseForm key={props.transactionType + ":" + props.selectedDate} {...props} /> : null;
}

function AddExpenseForm({
  onClose,
  onAdd,
  initialDraft,
  onUpdateRequired,
  selectedDate,
  transactionType,
  availableTags,
}: AddExpenseModalProps) {
  const { activeCategories } = useCategoryContext();
  const { showAlert } = useAppDialog();
  const isIncome = transactionType === 'income';
  const defaultMerchant = isIncome ? '수입' : '';
  const defaultDate = selectedDate || getTodayLocalDate();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const isSubmittingRef = useRef(false);

  const {
    merchant,
    amount,
    category,
    memo,
    date,
    tags,
    tagInput,
    setMerchant,
    setAmount,
    setCategory,
    setMemo,
    setDate,
    setTags,
    setTagInput,
  } = useExpenseFormState({
    initial: initialDraft ?? {
      merchant: defaultMerchant,
      amount: '',
      category: isIncome ? 'etc' : resolveDefaultCategoryKey(activeCategories),
      memo: '',
      date: defaultDate,
    },
  });

  const {
    splitMonthsInput,
    showSplitInput,
    splitMonthsError,
    toggleSplitInput,
    handleSplitMonthsInputChange,
    getValidSplitMonths,
  } = useMonthlySplitInput(initialDraft?.splitMonths);

  const handleSubmit = async () => {
    if (isSubmittingRef.current) {
      return;
    }

    const parsedAmount = parsePositiveExpenseAmount(amount);
    if (parsedAmount === null) {
      return;
    }

    let submission: Parameters<AddExpenseModalProps['onAdd']>;
    if (isIncome) {
      const item = memo.trim();
      if (!item) {
        return;
      }

      submission = ['수입', parsedAmount, 'etc', date, item];
    } else {
      const normalizedMerchant = trimExpenseMerchant(merchant);
      if (!normalizedMerchant) {
        return;
      }
      if (!activeCategories.some(item => item.key === category)) {
        await showAlert('선택한 카테고리를 사용할 수 없습니다. 카테고리를 다시 선택해 주세요.');
        return;
      }

      let splitMonths: number | undefined;
      if (showSplitInput) {
        const parsedMonths = getValidSplitMonths();
        if (parsedMonths === null) {
          return;
        }
        splitMonths = parsedMonths;
      }

      submission = [
        normalizedMerchant,
        parsedAmount,
        category,
        date,
        toOptionalMemo(memo),
        splitMonths,
      ];
      const tagDraft = validateExpenseTags([...tags, tagInput]);
      if ('error' in tagDraft) {
        await showAlert(tagDraft.error);
        return;
      }
      if (tagDraft.tags.length > 0) submission.push(tagDraft.tags);
    }

    isSubmittingRef.current = true;
    setIsSubmitting(true);
    try {
      const pendingAdd = onAdd(...submission);
      onClose();
      await pendingAdd;
    } catch (error) {
      if (isCommandUpdateRequired(error)) {
        onUpdateRequired?.({
          merchant, amount, category, memo, date, tags, tagInput,
          ...(showSplitInput ? { splitMonths: splitMonthsInput } : {}),
        });
        return;
      }
      console.error(`${transactionType === 'income' ? '수입' : '지출'} 추가 오류:`, error);
      await showAlert(
        `${transactionType === 'income' ? '수입' : '지출'}을 저장하지 못했습니다. `
          + '최신 내역을 확인한 뒤 다시 시도해 주세요.',
        `${transactionType === 'income' ? '수입' : '지출'} 추가 실패`
      );
    } finally {
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  const actions = (
    <ExpenseActionButtons
      size={isIncome ? 'default' : 'large'}
      className={isIncome ? 'mt-6 gap-3' : 'expense-edit-actions'}
      leftButton={{
        label: '취소',
        onClick: onClose,
        variant: isIncome ? 'outline' : 'neutral',
      }}
      rightButton={{
        label: isSubmitting ? '추가 중...' : '추가',
        onClick: () => void handleSubmit(),
        icon: !isIncome && <Check aria-hidden className="h-4 w-4" />,
        disabled: isSubmitting || (isIncome
          ? parsePositiveExpenseAmount(amount) === null || memo.trim().length === 0
          : !isExpenseSubmitEnabled(merchant, amount)),
      }}
    />
  );

  if (!isIncome) {
    return (
      <ExpenseDialog
        title="지출 추가"
        detail={date ? `${date} · 수동` : '수동'}
        onClose={onClose}
        isSubmitting={isSubmitting}
      >
        <ExpenseFormFields
          merchant={merchant}
          onMerchantChange={setMerchant}
          amount={amount}
          onAmountChange={setAmount}
          category={category}
          onCategoryChange={setCategory}
          memo={memo}
          onMemoChange={setMemo}
          tags={tags}
          onTagsChange={setTags}
          tagInput={tagInput}
          onTagInputChange={setTagInput}
          availableTags={availableTags}
          date={date}
          onDateChange={setDate}
          monthlySplit={{
            enabled: true,
            showSplitInput,
            splitMonthsInput,
            splitMonthsError,
            onToggle: toggleSplitInput,
            onSplitMonthsInputChange: handleSplitMonthsInputChange,
          }}
        />
        {actions}
      </ExpenseDialog>
    );
  }

  return (
    <ModalOverlay onClose={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="add-expense-modal-title"
        className="m-4 w-full max-w-md rounded-2xl bg-white p-6 shadow-xl"
      >
        <h2 id="add-expense-modal-title" className="mb-6 text-xl font-bold text-slate-800">수입 추가</h2>
        <div className="space-y-4">
          <div>
            <label className="mb-1 block text-sm font-medium text-slate-700">항목</label>
            <input
              type="text"
              value={memo}
              onChange={(event) => setMemo(event.target.value)}
              placeholder="항목을 입력하세요"
              className="w-full rounded-lg border border-slate-300 px-4 py-2 focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
          </div>

          <div>
            <label className="mb-1 block text-sm font-medium text-slate-700">금액</label>
            <AmountInput value={amount} onChange={setAmount} className="px-4" />
          </div>

          <div>
            <label className="mb-1 block text-sm font-medium text-slate-700">날짜</label>
            <div className="relative">
              <input
                type="date"
                value={date}
                onChange={(event) => setDate(event.target.value)}
                className="w-full appearance-none rounded-lg border border-slate-300 px-4 py-2 pr-12 focus:outline-none focus:ring-2 focus:ring-blue-500 [&::-webkit-calendar-picker-indicator]:absolute [&::-webkit-calendar-picker-indicator]:right-0 [&::-webkit-calendar-picker-indicator]:h-full [&::-webkit-calendar-picker-indicator]:w-12 [&::-webkit-calendar-picker-indicator]:cursor-pointer [&::-webkit-calendar-picker-indicator]:opacity-0"
              />
              <ChevronDown className="pointer-events-none absolute right-4 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            </div>
          </div>
        </div>
        {actions}
      </div>
    </ModalOverlay>
  );
}
