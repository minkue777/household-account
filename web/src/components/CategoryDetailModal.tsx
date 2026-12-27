'use client';

import { useLayoutEffect, useRef } from 'react';
import { TriangleAlert, X } from 'lucide-react';
import ModalOverlay, { ledgerOverlayClass } from '@/components/common/ModalOverlay';
import { Expense, Category, TransactionType } from '@/types/expense';
import { useCategoryContext } from '@/contexts/CategoryContext';
import { categoryBudgetProgress } from '@/features/category-budget/monthlyBudget';
import CategoryBadge from './common/CategoryBadge';
import CategoryBudgetBar from './CategoryBudgetBar';
import DailyTransactionList from './DailyTransactionList';

interface CategoryDetailModalProps {
  category: Category;
  expenses: Expense[];
  currentMonth: number;
  onClose: () => void;
  onExpenseClick: (expense: Expense) => void;
  transactionType: TransactionType;
}

export default function CategoryDetailModal({
  category,
  expenses,
  currentMonth,
  onClose,
  onExpenseClick,
  transactionType,
}: CategoryDetailModalProps) {
  const closeRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => { closeRef.current?.focus({ preventScroll: true }); }, []);
  const { getCategoryLabel, getCategoryColor, getCategoryBudget } = useCategoryContext();
  const label = getCategoryLabel(category);
  const color = getCategoryColor(category);
  const entries = expenses.filter(expense => expense.category === category);
  const total = entries.reduce((sum, expense) => sum + expense.amount, 0);
  const budget = transactionType === 'expense' ? getCategoryBudget(category) ?? 0 : 0;
  const { hasBudget, percentage, overrun } = categoryBudgetProgress(total, budget);

  return (
    <ModalOverlay className={ledgerOverlayClass} onClose={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={label}
        onKeyDown={event => { if (event.key === 'Escape') onClose(); }}
        className="my-auto flex max-h-[80dvh] w-full max-w-lg flex-col overflow-hidden rounded-2xl bg-white shadow-xl"
      >
        <div className="winter-dialog-header flex shrink-0 items-center gap-3 px-4 py-3">
          <div className="flex min-w-0 items-center gap-3">
            <CategoryBadge label={label} color={color} round />
            <div className="min-w-0">
              <h3 className="truncate text-lg font-semibold">{label}</h3>
              <p className="text-sm tabular-nums text-emerald-50">{currentMonth}월 · {entries.length}건</p>
            </div>
          </div>
          <div aria-hidden="true" className="winter-dialog-ornaments" />
          <button
            ref={closeRef}
            type="button"
            onClick={onClose}
            className="winter-dialog-icon shrink-0 rounded-lg"
            aria-label="닫기"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="shrink-0 border-b border-slate-200/80 px-4 py-3 text-[13px] tabular-nums tracking-tight">
          <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
            <p className="text-slate-500">
              <strong className="text-[18px] font-bold text-[#192635]">{total.toLocaleString()}원</strong>
              {hasBudget ? ` / ${budget.toLocaleString()}원 (${Math.round(percentage)}%)` : ''}
            </p>
            {hasBudget && (
              <p className={`ml-auto flex items-center gap-1 font-semibold ${overrun > 0 ? 'text-[#c03d4b]' : 'text-[#126047]'}`}>
                {overrun > 0 && <TriangleAlert aria-hidden className="h-3.5 w-3.5" />}
                {overrun > 0 ? `${overrun.toLocaleString()}원 초과` : `${(budget - total).toLocaleString()}원 남음`}
              </p>
            )}
          </div>
          {hasBudget && (
            <CategoryBudgetBar
              label={label}
              color={overrun > 0 ? '#ef6874' : color}
              percentage={percentage}
              className="mt-2 h-1.5 bg-slate-100"
            />
          )}
        </div>

        <div className="overflow-y-auto overscroll-contain pl-4 pr-3">
          <DailyTransactionList expenses={entries} transactionType={transactionType} onExpenseClick={onExpenseClick} />
        </div>
      </div>
    </ModalOverlay>
  );
}
