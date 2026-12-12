'use client';

import { X } from 'lucide-react';
import Portal from '@/components/common/Portal';
import { Expense, Category, TransactionType } from '@/types/expense';
import { useCategoryContext } from '@/contexts/CategoryContext';
import { categoryBudgetProgress } from '@/features/category-budget/monthlyBudget';
import CategoryBudgetBar from './CategoryBudgetBar';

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
  const { getCategoryLabel, getCategoryColor, getCategoryBudget } = useCategoryContext();
  const label = getCategoryLabel(category);
  const color = getCategoryColor(category);
  const total = expenses.reduce((sum, expense) => sum + expense.amount, 0);
  const budget = transactionType === 'expense' ? getCategoryBudget(category) ?? 0 : 0;
  const { hasBudget, percentage, overrun } = categoryBudgetProgress(total, budget);

  return (
    <Portal>
      <div
        className="fixed inset-0 z-[9999] flex items-center justify-center bg-slate-900/20 p-4 backdrop-blur-sm"
        onClick={onClose}
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-label={label}
          className="flex max-h-[80vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl bg-white shadow-xl"
          onClick={(event) => event.stopPropagation()}
        >
          <div className="flex items-center justify-between gap-2 p-4">
            <div className="flex min-w-0 items-center gap-3">
              <div
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-sm font-medium text-white"
                style={{ backgroundColor: color }}
              >
                {label.slice(0, 2)}
              </div>
              <div className="min-w-0">
                <h3 className="truncate text-lg font-semibold text-slate-800">{label}</h3>
                <p className="text-sm text-slate-500">{currentMonth}월 · {expenses.length}건</p>
              </div>
            </div>
            <button
              onClick={onClose}
              className="rounded-lg p-2 transition-colors hover:bg-slate-100"
              aria-label="닫기"
            >
              <X className="h-5 w-5 text-slate-500" />
            </button>
          </div>

          <div className="border-b border-slate-100 px-4 pb-4 text-sm tabular-nums">
            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
              <p className="font-semibold text-slate-800">
                {total.toLocaleString()}원
                {hasBudget ? ` / ${budget.toLocaleString()}원 (${Math.round(percentage)}%)` : ''}
              </p>
              {hasBudget && (
                <p className={overrun > 0 ? 'font-semibold text-[#c03d4b]' : 'text-slate-600'}>
                  {overrun > 0 ? `${overrun.toLocaleString()}원 초과` : `${(budget - total).toLocaleString()}원 남음`}
                </p>
              )}
            </div>
            {hasBudget && (
              <CategoryBudgetBar
                label={label}
                color={overrun > 0 ? '#ef6874' : color}
                percentage={percentage}
                className="mt-[7px] h-1 bg-slate-100"
              />
            )}
          </div>

          <div className="overflow-y-auto p-4">
            <div className="space-y-2">
              {expenses.map((expense) => (
                <button
                  key={expense.id}
                  type="button"
                  onClick={() => onExpenseClick(expense)}
                  className="flex w-full items-center justify-between rounded-xl bg-slate-50 p-3 text-left transition-colors hover:bg-slate-100"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-slate-800">{expense.merchant}</div>
                    <div className="text-xs text-slate-500">
                      {expense.date}
                      {expense.memo ? ` · ${expense.memo}` : ''}
                    </div>
                  </div>
                  <div className="ml-3 flex-shrink-0 font-semibold text-slate-800">
                    {expense.amount.toLocaleString()}원
                  </div>
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>
    </Portal>
  );
}
