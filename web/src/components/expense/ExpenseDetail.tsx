'use client';

import { useCallback, useLayoutEffect, useState } from 'react';
import { Plus } from 'lucide-react';
import type { Expense, TransactionType } from '@/types/expense';
import type { SplitItem } from '@/lib/expenseService';
import {
  runCancelSplitGroupAction,
  runRestoreItemSplitAction,
  runSplitMonthsAction,
  runUpdateSplitGroupAction,
} from '@/lib/utils/monthlySplitActions';
import ExpenseItem from './ExpenseItem';
import ExpenseEditModal from './ExpenseEditModal';
import { useExpenseEditor } from './hooks/useExpenseEditor';
import ExpenseSplitModal from './ExpenseSplitModal';
import { useDragAndDrop } from './hooks/useDragAndDrop';
import { useAppDialog } from '@/contexts/AppDialogContext';
import { getClientSessionScope } from '@/composition/clientSessionScope';

interface ExpenseDetailProps {
  date: string;
  expenses: Expense[];
  dayTotal?: number;
  availableTags?: string[];
  onTagClick?: (tag: string) => void;
  onExpenseUpdate?: (
    expenseId: string,
    data: { amount?: number; memo?: string; category?: string; merchant?: string; date?: string; tags?: string[] },
    expectedVersion?: number,
    rememberForNextTime?: boolean
  ) => Promise<void> | void;
  onDelete?: (expenseId: string, expectedVersion?: number) => Promise<void> | void;
  onAddExpense?: () => void;
  onSplitExpense?: (
    expense: Expense,
    splits: SplitItem[]
  ) => Promise<void> | void;
  onMergeExpenses?: (
    targetExpense: Expense,
    sourceExpense: Expense
  ) => void | Promise<void>;
  onUnmergeExpense?: (expense: Expense) => void | Promise<void>;
  autoEditExpenseId?: string | null;
  onAutoEditHandled?: () => void;
  transactionType: TransactionType;
}

const weekdays = ['일', '월', '화', '수', '목', '금', '토'];

export default function ExpenseDetail(props: ExpenseDetailProps) {
  const { date, expenses, dayTotal, transactionType, onAddExpense } = props;
  const dateValue = new Date(date);
  const showDayTotal = transactionType === 'expense' && dayTotal !== undefined;
  return (
    <div className="ledger-summary-card">
      <div className="winter-day-title flex flex-wrap items-center gap-x-2">
        <h3 className="font-bold tracking-tight">
          {dateValue.getUTCMonth() + 1}월 {dateValue.getUTCDate()}일 ({weekdays[dateValue.getUTCDay()]})
        </h3>
        {showDayTotal && (
          <span className="text-[13px] font-medium">{expenses.length}건</span>
        )}
        <div className="winter-day-actions flex grow items-center">
          {showDayTotal && (
            <output aria-label="하루 지출 합계" className="font-semibold max-[347px]:text-[15px]">
              {dayTotal.toLocaleString()}원
            </output>
          )}
          {onAddExpense && (
            <button
              onClick={onAddExpense}
              className="-mr-3 grid h-11 w-11 place-items-center rounded-lg [@media(hover:hover)]:hover:bg-white/20"
              aria-label={transactionType === 'income' ? '수입 추가' : '지출 추가'}
            >
              <Plus className="h-5 w-5" strokeWidth={1.8} />
            </button>
          )}
        </div>
      </div>
      {/* 제목과 장식은 유지하고 편집·분리·드래그 상태만 날짜별로 초기화합니다. */}
      <DayTransactions key={date} {...props} />
    </div>
  );
}

function DayTransactions({
  expenses,
  availableTags,
  onTagClick,
  onExpenseUpdate,
  onDelete,
  onSplitExpense,
  onMergeExpenses,
  onUnmergeExpense,
  autoEditExpenseId,
  onAutoEditHandled,
  transactionType,
}: ExpenseDetailProps) {
  const { showAlert } = useAppDialog();
  const transactionLabel = transactionType === 'income' ? '수입' : '지출';
  // A pending date change or deletion can remove the row from this day's source.
  // Keep the selected transaction until the editor explicitly closes.
  const { expense: editingExpense, selectExpense: setEditingExpense, editorKey } = useExpenseEditor();
  const [splittingExpense, setSplittingExpense] = useState<Expense | null>(null);
  const handleMergeError = useCallback((error: unknown) => {
    const detail = error instanceof Error && error.message.trim() !== ''
      ? `\n\n${error.message}`
      : '';
    void showAlert(
      `합치기 작업을 완료하지 못했습니다. 최신 내역을 확인한 뒤 다시 시도해 주세요.${detail}`,
      '합치기 실패'
    );
  }, [showAlert]);
  const {
    draggingExpenseId,
    setDraggingExpenseId,
    dragOverExpenseId,
    setDragOverExpenseId,
    findItemAtPosition,
    handleTouchDragEnd,
    cancelTouchDrag,
    requestMerge,
    isMergePending,
    registerItemRef,
  } = useDragAndDrop({
    expenses,
    onMergeExpenses,
    onMergeError: handleMergeError,
  });

  useLayoutEffect(() => {
    if (!autoEditExpenseId || editingExpense?.id === autoEditExpenseId) {
      return;
    }

    const autoEditExpense = expenses.find((expense) => expense.id === autoEditExpenseId);
    if (!autoEditExpense) {
      return;
    }

    setSplittingExpense(null);
    setEditingExpense(autoEditExpense);
    onAutoEditHandled?.();
  }, [autoEditExpenseId, editingExpense, expenses, onAutoEditHandled, setEditingExpense]);


  const openExpenseEditor = (expense: Expense) => {
    setSplittingExpense(null);
    setEditingExpense(expense);
  };

  const handleSaveEdit = (
    expense: Expense,
    updates: { amount?: number; memo?: string; category?: string; merchant?: string; date?: string; tags?: string[] },
    rememberForNextTime = false
  ): Promise<void> | void => {
    if (onExpenseUpdate && Object.keys(updates).length > 0) {
      return onExpenseUpdate(expense.id, updates, expense.aggregateVersion, rememberForNextTime);
    }
  };

  const handleSplitMonths = async (expense: Expense, months: number) => {
    if (!onDelete) return;
    await runSplitMonthsAction({
      expense,
      months,
      alertFn: (message) => void showAlert(message),
    });
  };

  return (
    <>
      {draggingExpenseId && (
        <div className="mb-2 rounded-lg bg-blue-100 px-3 py-1.5 text-center text-xs text-blue-700">
          다른 항목 위에 놓으면 합쳐집니다
        </div>
      )}
      {isMergePending && (
        <div className="mb-2 rounded-lg bg-amber-100 px-3 py-1.5 text-center text-xs text-amber-700">
          지출을 합치는 중입니다
        </div>
      )}

      <div className="divide-y divide-slate-100">
        {expenses.length === 0 && (
          <div className="py-8 text-center text-slate-400">{transactionLabel} 내역이 없습니다</div>
        )}
        {expenses.map((expense) => (
          <ExpenseItem
            key={expense.id}
            expense={expense}
            allExpenses={expenses}
            onEdit={openExpenseEditor}
            onTagClick={onTagClick}
            onMergeExpenses={requestMerge}
            draggingExpenseId={draggingExpenseId}
            setDraggingExpenseId={setDraggingExpenseId}
            dragOverExpenseId={dragOverExpenseId}
            setDragOverExpenseId={setDragOverExpenseId}
            findItemAtPosition={findItemAtPosition}
            handleTouchDragEnd={handleTouchDragEnd}
            cancelTouchDrag={cancelTouchDrag}
            mergeDisabled={isMergePending || !onMergeExpenses}
            registerItemRef={registerItemRef}
            transactionType={transactionType}
          />
        ))}
      </div>

      {editingExpense && (
        <ExpenseEditModal
          key={editorKey}
          expense={editingExpense}
          availableTags={availableTags}
          isOpen
          onClose={() => setEditingExpense(null)}
          transactionType={transactionType}
          onSave={(updates, remember) => handleSaveEdit(editingExpense, updates, remember)}
          allowRememberMerchant={transactionType === 'expense' && onExpenseUpdate !== undefined}
          onUnmerge={
            onUnmergeExpense
              ? () => {
                  void (async () => onUnmergeExpense(editingExpense))()
                    .catch(handleMergeError);
                }
              : undefined
          }
          onOpenSplit={
            transactionType === 'expense' && onSplitExpense
              ? () => {
                  setEditingExpense(null);
                  setSplittingExpense(editingExpense);
                }
              : undefined
          }
          onSplitMonths={
            transactionType === 'expense' && onDelete
              ? (months) => handleSplitMonths(editingExpense, months)
              : undefined
          }
          onCancelSplitGroup={
            transactionType === 'expense' && editingExpense.splitGroupId
              ? () =>
                  runCancelSplitGroupAction({
                    expense: editingExpense,
                    alertFn: (message) => void showAlert(message),
                  })
              : undefined
          }
          onRestoreItemSplit={editingExpense.derivedFromTransactionId
            ? () => runRestoreItemSplitAction(editingExpense)
            : undefined}
          onUpdateSplitGroup={
            transactionType === 'expense' && editingExpense.splitGroupId
              ? (newMonths) =>
                  runUpdateSplitGroupAction({
                    expense: editingExpense,
                    newMonths,
                    alertFn: (message) => void showAlert(message),
                  })
              : undefined
          }
          onDelete={onDelete ? () => onDelete(editingExpense.id, editingExpense.aggregateVersion) : undefined}
          onNotifyPartner={
            transactionType === 'expense'
              ? async () => {
                  const session = getClientSessionScope();
                  const { notifyPartner } = await import('@/lib/partnerNotificationService');
                  if (session !== getClientSessionScope()) return;
                  await notifyPartner(editingExpense.id, editingExpense.aggregateVersion);
                }
              : undefined
          }
        />
      )}

      {splittingExpense && (
        <ExpenseSplitModal
          expense={splittingExpense}
          isOpen
          onClose={() => setSplittingExpense(null)}
          onSave={(splits) => onSplitExpense?.(splittingExpense, splits)}
        />
      )}
    </>
  );
}
