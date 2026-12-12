'use client';

import { useMemo } from 'react';
import type { Category, CategorySummary as CategoryTotals, Expense } from '@/types/expense';
import { useCategoryContext } from '@/contexts/CategoryContext';
import { categoryBudgetProgress } from '@/features/category-budget/monthlyBudget';

interface CategorySummaryProps {
  expenses: Expense[];
  onCategoryClick: (category: Category) => void;
  ledgerLoading?: boolean;
}

export default function CategorySummary({
  expenses,
  onCategoryClick,
  ledgerLoading = false,
}: CategorySummaryProps) {
  const { categories, isLoading, getCategoryLabel, getCategoryColor, getCategoryBudget } = useCategoryContext();

  const categorySummary = useMemo(() => {
    const totals = new Map<Category, CategoryTotals>();
    for (const { category, amount } of expenses) {
      const row = totals.get(category) ?? { category, total: 0, count: 0 };
      row.total += amount;
      row.count += 1;
      totals.set(category, row);
    }

    const order = new Map(categories.map((category, index) => [category.key, index]));
    return Array.from(totals.values()).sort((a, b) =>
      (order.get(a.category) ?? categories.length) - (order.get(b.category) ?? categories.length)
    );
  }, [expenses, categories]);

  if (isLoading || ledgerLoading) {
    return (
      <div className="space-y-2 animate-pulse">
        {[1, 2, 3].map((index) => (
          <div key={index} className="h-10 rounded bg-slate-100" />
        ))}
      </div>
    );
  }

  return (
    <div className="divide-y divide-slate-100">
      {categorySummary.map(({ category, total, count }) => {
        const label = getCategoryLabel(category);
        const color = getCategoryColor(category);
        const budget = getCategoryBudget(category) ?? 0;
        const { hasBudget, percentage, overrun } = categoryBudgetProgress(total, budget);
        const barWidth = Math.min(percentage, 100);
        const usage = `${Math.round(percentage)}% 사용`;

        return (
          <button
            type="button"
            key={category}
            className="block w-full py-3 text-left last:pb-2 [@media(hover:hover)]:hover:bg-slate-50"
            onClick={() => onCategoryClick(category)}
          >
            <span className="flex flex-wrap items-center justify-between gap-x-2">
              <span className="flex min-w-0 items-center gap-2">
                <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: color }} />
                <span className="truncate text-[15px] font-medium">{label}</span>
                <span className="shrink-0 text-[13px] font-medium text-slate-500">{count}건</span>
              </span>
              <span className="ml-auto font-semibold">{total.toLocaleString()}원</span>
            </span>
            {hasBudget && (
              <span className={`mt-1 grid grid-cols-[minmax(63px,auto)_1fr_minmax(98px,auto)] items-center gap-x-1.5 gap-y-1 text-[13px] font-medium lg:max-xl:grid-cols-[auto_1fr] ${
                overrun > 0 ? 'text-red-600' : 'text-slate-600'
              }`}>
                <span className="font-semibold">{usage}</span>
                <span
                  role="progressbar"
                  aria-label={`${label} 예산 사용률`}
                  aria-valuenow={barWidth}
                  aria-valuetext={usage}
                  className="h-1.5 overflow-hidden rounded-full bg-slate-100 lg:max-xl:col-span-2 lg:max-xl:row-start-2"
                >
                  <span
                    className="block h-full rounded-full"
                    style={{ width: `${barWidth}%`, backgroundColor: overrun > 0 ? '#f45663' : color }}
                  />
                </span>
                <span className="text-right">
                  {overrun > 0 ? `${overrun.toLocaleString()}원 초과` : `${(budget - total).toLocaleString()}원 남음`}
                </span>
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
