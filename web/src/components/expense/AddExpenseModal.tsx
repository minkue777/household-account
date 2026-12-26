'use client';

import { useEffect, useRef, useState } from 'react';
import { Check } from 'lucide-react';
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
import { getSeoulLocalTime, getTodayLocalDate } from '@/lib/utils/date';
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

function ManualEntryDetail({ date }: { date: string }) {
  const [time, setTime] = useState(() => getSeoulLocalTime());

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    function syncTime() {
      clearTimeout(timer);
      const now = new Date();
      setTime(getSeoulLocalTime(now));
      timer = setTimeout(syncTime, 60_000 - now.getTime() % 60_000);
    }
    syncTime();
    document.addEventListener('visibilitychange', syncTime);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', syncTime);
    };
  }, []);

  return [date, time, '수동'].filter(Boolean).join(' · ');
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
    if (parsedAmount === null || !date) {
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
      className="expense-edit-actions"
      leftButton={{
        label: '취소',
        onClick: onClose,
      }}
      rightButton={{
        label: isSubmitting ? '추가 중...' : '추가',
        onClick: () => void handleSubmit(),
        icon: <Check aria-hidden className="h-4 w-4" />,
        disabled: isSubmitting || !date || (isIncome
          ? parsePositiveExpenseAmount(amount) === null || memo.trim().length === 0
          : !isExpenseSubmitEnabled(merchant, amount)),
      }}
    />
  );

  return (
    <ExpenseDialog
      title={isIncome ? '수입 추가' : '지출 추가'}
      detail={<ManualEntryDetail date={date} />}
      onClose={onClose}
      isSubmitting={isSubmitting}
    >
      <ExpenseFormFields
        transactionType={transactionType}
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
