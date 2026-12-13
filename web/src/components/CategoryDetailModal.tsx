'use client';

import { ChevronRight, TriangleAlert, X } from 'lucide-react';
import Portal from '@/components/common/Portal';
import { Expense, Category, TransactionType } from '@/types/expense';
import { useCategoryContext } from '@/contexts/CategoryContext';
import { categoryBudgetProgress } from '@/features/category-budget/monthlyBudget';
import { categoryBadgeStyle } from '@/features/category-budget/categoryPalette';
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
  const days = new Map<string, Expense[]>();
  for (const expense of expenses) {
    const group = days.get(expense.date);
    if (group) group.push(expense);
    else days.set(expense.date, [expense]);
  }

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
          className="flex max-h-[80dvh] w-full max-w-lg flex-col overflow-hidden rounded-2xl bg-white shadow-xl"
          onClick={(event) => event.stopPropagation()}
        >
          <div className="winter-dialog-header flex shrink-0 items-center gap-3 px-4 py-3">
            <div className="flex min-w-0 items-center gap-3">
              <div
                aria-hidden="true"
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-sm font-semibold ring-2 ring-white/75"
                style={categoryBadgeStyle(color, 'circle')}
              >
                {label.slice(0, 2)}
              </div>
              <div className="min-w-0">
                <h3 className="truncate text-lg font-semibold">{label}</h3>
                <p className="text-sm tabular-nums text-emerald-50">{currentMonth}월 · {expenses.length}건</p>
              </div>
            </div>
            <div aria-hidden="true" className="winter-dialog-ornaments" />
            <button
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

          <div className="divide-y divide-[#e6edf1] overflow-y-auto overscroll-contain pl-4 pr-3">
            {Array.from(days, ([date, entries]) => {
              const day = new Date(date);
              const weekday = day.getUTCDay();
              const dayColor = weekday === 0 ? 'bg-rose-50 text-rose-700'
                : weekday === 6 ? 'bg-blue-50 text-blue-700' : 'bg-[#f0f5f4] text-[#305c52]';

              return (
                <div key={date} className="flex items-start gap-3 py-1">
                  <time dateTime={date} className={`mt-2 w-10 shrink-0 rounded-[10px] py-1 text-center ${dayColor}`}>
                    <span className="block text-[17px] font-bold leading-5 tabular-nums">{day.getUTCDate()}</span>
                    <span className="block text-[11px] font-medium leading-4">{'일월화수목금토'[weekday]}요일</span>
                  </time>
                  <div className="min-w-0 flex-1 divide-y divide-slate-100">
                    {entries.map(expense => (
                      <button
                        key={expense.id}
                        type="button"
                        onClick={() => onExpenseClick(expense)}
                        className="flex min-h-[60px] w-full items-center gap-2 py-2.5 text-left active:bg-slate-100 [@media(hover:hover)]:hover:bg-slate-50"
                      >
                        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                          <span className="sr-only">{date} </span>
                          <span className="block break-keep text-[15px] font-[560] leading-5 tracking-tight text-slate-800">{expense.merchant}</span>
                          {(expense.time || expense.memo) && (
                            <span className="mt-0.5 block text-xs leading-[17px] text-slate-500">
                              {expense.time}{expense.time && expense.memo && ' · '}{expense.memo}
                            </span>
                          )}
                        </span>
                        <span className="max-w-[55%] shrink-0 text-right text-[15px] font-[660] tabular-nums tracking-tight text-[#192635] [overflow-wrap:anywhere]">
                          {expense.amount.toLocaleString()}원
                        </span>
                        <ChevronRight aria-hidden className="-ml-1 h-3.5 w-3.5 shrink-0 text-slate-400" />
                      </button>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </Portal>
  );
}
