'use client';

import { useState } from 'react';
import type { Expense, TransactionType } from '@/types/expense';
import { getLedgerPrimaryText, getLedgerSecondaryText } from '@/lib/utils/ledgerDisplay';
import { useCategoryContext } from '@/contexts/CategoryContext';
import ExpenseTags from './ExpenseTags';
import { useLongPressDrag } from '@/platform/interaction/longPressGesture';

interface ExpenseItemProps {
  expense: Expense;
  allExpenses: Expense[];
  onEdit: (expense: Expense) => void;
  onTagClick?: (tag: string) => void;
  onMergeExpenses?: (
    targetExpense: Expense,
    sourceExpense: Expense
  ) => void | Promise<void>;
  // 드래그 앤 드롭 props
  draggingExpenseId: string | null;
  setDraggingExpenseId: (id: string | null) => void;
  dragOverExpenseId: string | null;
  setDragOverExpenseId: (id: string | null) => void;
  findItemAtPosition: (x: number, y: number) => string | null;
  handleTouchDragEnd: (
    sourceId: string,
    targetId: string | null
  ) => Promise<void>;
  cancelTouchDrag: () => void;
  mergeDisabled: boolean;
  registerItemRef: (id: string, element: HTMLDivElement | null) => void;
  transactionType: TransactionType;
}

export default function ExpenseItem({
  expense,
  allExpenses,
  onEdit,
  onTagClick,
  onMergeExpenses,
  draggingExpenseId,
  setDraggingExpenseId,
  dragOverExpenseId,
  setDragOverExpenseId,
  findItemAtPosition,
  handleTouchDragEnd,
  cancelTouchDrag,
  mergeDisabled,
  registerItemRef,
  transactionType,
}: ExpenseItemProps) {
  const { getCategoryLabel, getCategoryColor } = useCategoryContext();

  const [isDragOver, setIsDragOver] = useState(false);
  const isDragging = draggingExpenseId === expense.id;
  const isDropTarget = dragOverExpenseId === expense.id && draggingExpenseId !== expense.id;

  const expenseColor = getCategoryColor(expense.category);
  const expenseLabel = getCategoryLabel(expense.category);
  const isIncome = transactionType === 'income';
  const primaryText = getLedgerPrimaryText(expense, transactionType);
  const secondaryText = getLedgerSecondaryText(expense, transactionType);

  const touch = useLongPressDrag({
    disabled: mergeDisabled,
    onStart: setDraggingExpenseId,
    onHover: setDragOverExpenseId,
    findTarget: findItemAtPosition,
    onCancel: cancelTouchDrag,
    onDrop(sourceId, targetId) {
      void handleTouchDragEnd(sourceId, targetId).catch(cancelTouchDrag);
    },
  });

  // 데스크톱 드래그 앤 드롭 핸들러
  const handleDragStart = (e: React.DragEvent) => {
    if (mergeDisabled || touch.isTouching()) {
      e.preventDefault();
      return;
    }
    e.dataTransfer.setData('expense-id', expense.id);
    e.dataTransfer.effectAllowed = 'move';
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    const draggedId = e.dataTransfer.types.includes('expense-id');
    if (draggedId) {
      setIsDragOver(true);
      e.dataTransfer.dropEffect = 'move';
    }
  };

  const handleDragLeave = () => {
    setIsDragOver(false);
  };

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
    if (mergeDisabled) return;
    const sourceId = e.dataTransfer.getData('expense-id');

    if (sourceId && sourceId !== expense.id && onMergeExpenses) {
      const sourceExpense = allExpenses.find((exp) => exp.id === sourceId);
      if (sourceExpense) {
        try {
          await onMergeExpenses(expense, sourceExpense);
        } catch {
          // 상위 merge coordinator가 실패 안내와 rollback을 담당합니다.
        }
      }
    }
  };

  const handleClick = (event: React.MouseEvent) => {
    if (touch.suppressClick()) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    onEdit(expense);
  };

  return (
    <div className="relative" ref={(el) => registerItemRef(expense.id, el)}>
      <div
        data-testid="expense-item"
        draggable={!mergeDisabled && !touch.touching}
        onDragStart={handleDragStart}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        onTouchStart={(event) => touch.start(event, expense.id)}
        onTouchMove={touch.move}
        onTouchEnd={touch.end}
        onTouchCancel={touch.cancel}
        onClick={handleClick}
        onContextMenu={(event) => {
          if (touch.isTouching()) event.preventDefault();
        }}
        style={{ touchAction: isDragging || draggingExpenseId ? 'none' : 'pan-y' }}
        className={`flex items-center justify-between rounded-xl transition-colors cursor-pointer select-none ${
          isIncome ? 'p-3 bg-slate-50' : 'min-h-[60px] py-2'
        } ${
          isDragging
            ? 'bg-blue-200 border-2 border-blue-500 scale-105 shadow-lg opacity-90'
            : isDropTarget || isDragOver
            ? 'bg-blue-100 border-2 border-blue-400 border-dashed'
            : '[@media(hover:hover)]:hover:bg-slate-50'
        }`}
      >
        <div className="flex items-center gap-3 flex-1 min-w-0">
          <div
            className={`grid shrink-0 place-items-center rounded-full text-xs font-semibold ${
              isIncome ? 'h-10 w-10 bg-emerald-500 text-white' : 'h-[37px] w-[37px] bg-slate-100 text-slate-700'
            }`}
            style={isIncome ? undefined : {
              backgroundColor: `color-mix(in srgb, ${expenseColor} 19%, white)`,
              color: `color-mix(in srgb, ${expenseColor} 48%, #0f172a)`,
            }}
          >
            {isIncome ? '수입' : expenseLabel.slice(0, 2)}
          </div>
          <div className="min-w-0 flex-1">
            <div className={`truncate text-slate-800 ${isIncome ? 'font-medium' : 'text-[15px] font-semibold'}`}>
              {primaryText}
            </div>
            {(secondaryText || (transactionType === 'expense' && !!expense.tags?.length)) && (
              <div className="flex min-w-0 flex-wrap items-baseline gap-x-1 text-xs leading-4 text-slate-500">
                {secondaryText && <span className="min-w-0 max-w-full truncate">{secondaryText}</span>}
                {transactionType === 'expense' && <ExpenseTags tags={expense.tags} onTagClick={onTagClick} />}
              </div>
            )}
          </div>
        </div>
        <div className="ml-2 shrink-0 font-semibold text-slate-800">
          {expense.amount.toLocaleString()}원
        </div>
      </div>

    </div>
  );
}
