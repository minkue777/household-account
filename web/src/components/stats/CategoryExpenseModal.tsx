'use client';

import { useMemo, useState } from 'react';
import { ChevronRight, X } from 'lucide-react';
import { Expense, Category } from '@/types/expense';
import { useCategoryContext } from '@/contexts/CategoryContext';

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
  const { months, count, total } = useMemo(() => {
    const groups = new Map<string, { month: string; expenses: Expense[]; total: number }>();
    let count = 0;
    let total = 0;
    for (const expense of expenses) {
      if (expense.category !== category) continue;
      const month = expense.date.slice(0, 7);
      let group = groups.get(month);
      if (!group) {
        group = { month, expenses: [], total: 0 };
        groups.set(month, group);
      }
      group.expenses.push(expense);
      group.total += expense.amount;
      count++;
      total += expense.amount;
    }
    const months = Array.from(groups.values()).sort((left, right) => right.month.localeCompare(left.month));
    return { months, count, total };
  }, [expenses, category]);
  const visibleExpenses = useMemo(() => {
    if (!expandedMonth) return [];
    const group = months.find(group => group.month === expandedMonth);
    return group ? group.expenses.slice().sort((left, right) => right.date.localeCompare(left.date)) : [];
  }, [months, expandedMonth]);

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
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-sm font-semibold text-white ring-2 ring-white/75"
              style={{ backgroundColor: getCategoryColor(category) }}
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
          <div className="divide-y divide-[#e6edf1]">
            {months.map(group => {
              const { month } = group;
              const [year, monthNumber] = month.split('-');
              const expanded = expandedMonth === month;
              return (
                <div key={month} className="py-1">
                  <button
                    type="button"
                    aria-expanded={expanded}
                    onClick={() => setExpandedMonth(expanded ? null : month)}
                    className="flex min-h-12 w-full flex-wrap items-center gap-x-1.5 rounded-lg px-1.5 py-2 text-left text-sm aria-expanded:bg-emerald-50 [@media(hover:hover)]:hover:bg-slate-100 transition-colors"
                  >
                    <ChevronRight aria-hidden="true" className={`h-4 w-4 shrink-0 text-slate-400 transition-transform ${expanded ? 'rotate-90' : ''}`} />
                    <span className="font-medium text-slate-800">{year}년 {Number(monthNumber)}월</span>
                    <span className="text-xs text-slate-500">{group.expenses.length}건</span>
                    <span className="ml-auto text-[15px] font-semibold tabular-nums tracking-tight text-[#192635] [overflow-wrap:anywhere]">{group.total.toLocaleString()}원</span>
                  </button>
                  {expanded && <div className="divide-y divide-slate-100">
                    {visibleExpenses.map(expense => (
                      <button
                        type="button"
                        key={expense.id}
                        onClick={() => onExpenseClick(expense)}
                        className="flex w-full items-center justify-between px-2 py-3 text-left text-sm [@media(hover:hover)]:hover:bg-slate-50 transition-colors"
                      >
                        <span className="min-w-0 flex-1">
                          <span className="block font-medium text-slate-800 truncate">{expense.merchant}</span>
                          <span className="mt-0.5 block text-xs text-slate-500 [overflow-wrap:anywhere]">
                            {expense.date}{expense.memo && ` · ${expense.memo}`}
                          </span>
                        </span>
                        <span className="ml-3 max-w-[60%] shrink-0 text-right font-semibold tabular-nums text-slate-800 [overflow-wrap:anywhere]">{expense.amount.toLocaleString()}원</span>
                      </button>
                    ))}
                  </div>}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
