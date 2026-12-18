'use client';

import { useId, useState, useRef } from 'react';
import { Check, Coins, NotebookPen, Plus, Store, X } from 'lucide-react';
import type { Expense } from '@/types/expense';
import type { SplitItem } from '@/lib/expenseService';
import { parseNonNegativeInteger } from '@/lib/utils/decimalInput';
import ExpenseDialog from './ExpenseDialog';
import ExpenseActionButtons from './ExpenseActionButtons';
import CategorySelector from '../common/CategorySelector';
import { useAppDialog } from '@/contexts/AppDialogContext';
import { isCommandUpdateRequired } from '@/platform/functions-api/commandUpdateRequired';

interface ExpenseSplitModalProps {
  expense: Expense;
  initialSplits?: SplitItem[];
  isOpen: boolean;
  onClose: () => void;
  onSave: (splits: SplitItem[]) => Promise<void> | void;
}

function balanceRemainingAmount(items: SplitItem[], total: number, remainderIndex: number): SplitItem[] {
  const assigned = items.reduce((sum, item, index) => index === remainderIndex ? sum : sum + item.amount, 0);
  return items.map((item, index) => index === remainderIndex
    ? { ...item, amount: Math.max(0, total - assigned) }
    : item);
}

export default function ExpenseSplitModal(props: ExpenseSplitModalProps) {
  return props.isOpen ? <ExpenseSplitForm key={props.expense.id} {...props} /> : null;
}

function ExpenseSplitForm({
  expense,
  initialSplits,
  onClose,
  onSave,
}: ExpenseSplitModalProps) {
  const id = useId();
  const { showAlert } = useAppDialog();
  const [splits, setSplits] = useState<SplitItem[]>(() => initialSplits ?? [
    { merchant: expense.merchant, amount: Math.floor(expense.amount / 2), category: expense.category, memo: '' },
    { merchant: expense.merchant, amount: expense.amount - Math.floor(expense.amount / 2), category: expense.category, memo: '' },
  ]);
  const [emptyAmountIndex, setEmptyAmountIndex] = useState<number | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const isSubmittingRef = useRef(false);

  const totalSplit = splits.reduce((sum, item) => sum + item.amount, 0);

  // 분할 항목 추가
  const handleAddSplit = () => {
    const remaining = Math.max(0, expense.amount - totalSplit);
    setSplits([...splits, { merchant: expense.merchant, amount: remaining, category: expense.category, memo: '' }]);
  };

  // 분할 항목 삭제
  const handleRemoveSplit = (index: number) => {
    if (splits.length <= 2) return;
    const remaining = splits.filter((_, i) => i !== index);
    setSplits(balanceRemainingAmount(remaining, expense.amount, remaining.length - 1));
    setEmptyAmountIndex(null);
  };

  // 분할 항목 수정
  const handleUpdateSplit = (index: number, field: keyof SplitItem, value: string | number) => {
    const newSplits = [...splits];
    if (field === 'amount') {
      const newAmount = Number(value) || 0;
      newSplits[index] = { ...newSplits[index], amount: newAmount };

      // 마지막 항목을 잔액으로 맞추되, 마지막을 직접 수정하면 바로 앞 항목을 조정합니다.
      const remainderIndex = index === newSplits.length - 1 ? index - 1 : newSplits.length - 1;
      setSplits(balanceRemainingAmount(newSplits, expense.amount, remainderIndex));
      return;
    } else {
      newSplits[index] = { ...newSplits[index], [field]: value };
    }
    setSplits(newSplits);
  };

  // 금액 입력 핸들러 (0 처리)
  const handleAmountInputChange = (index: number, value: string) => {
    const digits = /^\d{1,3}(,\d{3})+$/.test(value) ? value.replace(/,/g, '') : value;
    const numericValue = parseNonNegativeInteger(digits || '0');
    if (numericValue === null) return;
    setEmptyAmountIndex(value === '' ? index : null);
    handleUpdateSplit(index, 'amount', numericValue);
  };

  const getAmountInputValue = (index: number, amount: number) => {
    return emptyAmountIndex === index && amount === 0 ? '' : amount.toString();
  };

  // 분할 저장
  const handleSaveSplit = async () => {
    if (isSubmittingRef.current) {
      return;
    }

    if (totalSplit !== expense.amount) {
      void showAlert(
        `분할 금액의 합(${totalSplit.toLocaleString()}원)이 원래 금액(${expense.amount.toLocaleString()}원)과 일치하지 않습니다.`,
        '분할 금액 확인'
      );
      return;
    }
    if (splits.some((s) => s.amount <= 0)) {
      void showAlert('모든 분할 항목의 금액은 0보다 커야 합니다.', '분할 금액 확인');
      return;
    }

    isSubmittingRef.current = true;
    setIsSubmitting(true);
    try {
      const pendingSave = onSave(splits);
      onClose();
      await pendingSave;
    } catch (error) {
      if (isCommandUpdateRequired(error)) return;
      console.error('지출 분리 오류:', error);
      await showAlert(
        '지출을 나누지 못했습니다. 최신 내역을 확인한 뒤 다시 시도해 주세요.',
        '지출 분리 실패'
      );
    } finally {
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  return (
    <ExpenseDialog
      title="지출 내역 분리"
      detail={<>{expense.merchant} <span className="whitespace-nowrap">· {expense.amount.toLocaleString()}원</span></>}
      onClose={onClose}
      isSubmitting={isSubmitting}
    >
      <div className="mt-3 flex flex-wrap items-baseline justify-between gap-x-2 rounded-xl bg-slate-50 px-3 py-2.5 text-sm">
        <span className="font-medium text-slate-600">분할 합계</span>
        <span className={`ml-auto text-right font-semibold tabular-nums tracking-tight ${totalSplit === expense.amount ? 'text-emerald-800' : 'text-rose-700'}`}>
          {totalSplit.toLocaleString()}원 / {expense.amount.toLocaleString()}원
        </span>
      </div>
      {splits.length > 2 && (
        <p className="mt-2 break-keep text-xs leading-5 text-slate-500">
          마지막 항목이 남은 금액에 맞춰집니다. 마지막 항목을 수정하면 바로 앞 항목이 조정됩니다.
        </p>
      )}

      {splits.map((split, index) => {
        const itemId = `${id}-${index}`;
        const itemName = `항목 ${index + 1}`;
        return (
          <section
            key={index}
            role="group"
            aria-labelledby={`${itemId}-title`}
            className="expense-split-item -mx-3 mt-4 rounded-2xl border border-slate-200 px-3"
          >
            <div className="-mx-3 flex min-h-11 items-center gap-2 rounded-t-[15px] border-b border-rose-100 bg-rose-50 px-3">
              <h4 id={`${itemId}-title`} className="shrink-0 rounded-md bg-[#b61d34] px-2 py-1 text-sm font-semibold leading-5 text-white">
                {itemName}
              </h4>
              <span className="ml-auto text-right font-semibold tracking-tight text-[#981a30] [overflow-wrap:anywhere]">
                {split.amount.toLocaleString()}원
              </span>
              {splits.length > 2 && (
                <button
                  type="button"
                  onClick={() => handleRemoveSplit(index)}
                  className="-mr-3 grid size-11 shrink-0 place-items-center rounded-xl text-slate-600 active:bg-rose-100"
                  aria-label={`${itemName} 삭제`}
                >
                  <X aria-hidden className="size-5" />
                </button>
              )}
            </div>
            <div className="expense-row">
              <label htmlFor={`${itemId}-merchant`}><Store aria-hidden />가맹점명</label>
              <input
                id={`${itemId}-merchant`}
                type="text"
                value={split.merchant}
                onChange={(e) => handleUpdateSplit(index, 'merchant', e.target.value)}
              />
            </div>
            <div className="expense-row">
              <label htmlFor={`${itemId}-amount`}><Coins aria-hidden />금액</label>
              <div className="flex min-w-0 items-center gap-2">
                <input
                  id={`${itemId}-amount`}
                  type="text"
                  inputMode="numeric"
                  aria-label={`${itemName} 금액`}
                  className="flex-1 tabular-nums"
                  value={getAmountInputValue(index, split.amount)}
                  onChange={(e) => handleAmountInputChange(index, e.target.value)}
                  onFocus={() => { if (split.amount === 0) setEmptyAmountIndex(index); }}
                  onBlur={() => setEmptyAmountIndex(null)}
                />
                <span className="text-sm text-slate-500">원</span>
              </div>
            </div>
            <div className="expense-categories" role="group" aria-labelledby={`${itemId}-categories`}>
              <h5 id={`${itemId}-categories`} className="mb-2 text-sm font-semibold text-slate-600">카테고리</h5>
              <CategorySelector
                value={split.category}
                onChange={(category) => handleUpdateSplit(index, 'category', category)}
              />
            </div>
            <div className="expense-row">
              <label htmlFor={`${itemId}-memo`}><NotebookPen aria-hidden />메모</label>
              <input
                id={`${itemId}-memo`}
                type="text"
                value={split.memo || ''}
                onChange={(e) => handleUpdateSplit(index, 'memo', e.target.value)}
                placeholder="메모 입력"
              />
            </div>
          </section>
        );
      })}

      <button
        type="button"
        onClick={handleAddSplit}
        className="mt-4 flex min-h-11 w-full items-center justify-center gap-1 rounded-xl border border-rose-200 text-sm font-semibold text-rose-800 active:bg-rose-50"
      >
        <Plus aria-hidden className="size-4" />
        항목 추가
      </button>
      <ExpenseActionButtons
        className="expense-edit-actions"
        leftButton={{ label: '취소', onClick: onClose }}
        rightButton={{
          label: isSubmitting ? '나누는 중...' : '나누기',
          onClick: () => void handleSaveSplit(),
          icon: <Check aria-hidden className="size-4" />,
          disabled: isSubmitting,
        }}
      />
    </ExpenseDialog>
  );
}
