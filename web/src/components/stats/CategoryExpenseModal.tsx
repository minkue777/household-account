'use client';

import { useMemo, useState } from 'react';
import { X } from 'lucide-react';
import MonthlyTransactionList, { groupMonthlyTransactions } from '../MonthlyTransactionList';
import type { Expense, Category } from '@/types/expense';
import { useCategoryContext } from '@/contexts/CategoryContext';
import { categoryBadgeStyle } from '@/features/category-budget/categoryPalette';

interface CategoryExpenseModalProps {
  category: Category;
  expenses: Expense[];
  onClose: () => void;
  onExpenseClick: (expense: Expense) => void;
}

export default function CategoryExpenseModal({
  category,
  expenses,
  onClose,
  onExpenseClick,
}: CategoryExpenseModalProps) {
  const { getCategoryLabel, getCategoryColor } = useCategoryContext();
  const [expandedMonth, setExpandedMonth] = useState<string | null>(null);
  const { months, count, total } = useMemo(
    () => groupMonthlyTransactions(expenses, category), [expenses, category],
  );

  return (
    <div
      className="fixed inset-0 bg-slate-900/20 backdrop-blur-sm flex items-center justify-center z-50 p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`${getCategoryLabel(category)} 지출 내역`}
        className="flex max-h-[85dvh] w-full max-w-lg flex-col overflow-hidden rounded-2xl bg-white shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 모달 헤더 */}
        <div className="winter-dialog-header flex shrink-0 items-center justify-between px-4 py-3">
          <div className="flex min-w-0 items-center gap-3">
            <div
              aria-hidden="true"
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-sm font-semibold ring-2 ring-white/75"
              style={categoryBadgeStyle(getCategoryColor(category), 'circle')}
            >
              {getCategoryLabel(category).slice(0, 2)}
            </div>
            <div className="min-w-0">
              <h3 className="truncate text-lg font-semibold">
                {getCategoryLabel(category)}
              </h3>
              <p className="text-sm tabular-nums text-emerald-50">
                {count}건 · {total.toLocaleString()}원
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="winter-dialog-icon shrink-0 rounded-lg p-3"
            aria-label="닫기"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="overflow-y-auto px-3 py-1.5">
          <MonthlyTransactionList
            months={months}
            expandedMonth={expandedMonth}
            onExpandedMonthChange={setExpandedMonth}
            onExpenseClick={onExpenseClick}
          />
        </div>
      </div>
    </div>
  );
}
