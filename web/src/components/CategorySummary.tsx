'use client';

import { useMemo } from 'react';
import type { Category, Expense } from '@/types/expense';
import { useCategoryContext } from '@/contexts/CategoryContext';
import { categoryBudgetProgress } from '@/features/category-budget/monthlyBudget';
import CategoryBudgetBar from './CategoryBudgetBar';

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
    const totals = new Map<Category, number>();
    for (const { category, amount } of expenses) {
      totals.set(category, (totals.get(category) ?? 0) + amount);
    }

    const order = new Map(categories.map((category, index) => [category.key, index]));
    return Array.from(totals).sort(([a], [b]) =>
      (order.get(a) ?? categories.length) - (order.get(b) ?? categories.length)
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
    <div className="[container-type:inline-size]">
      {categorySummary.map(([category, total]) => {
        const label = getCategoryLabel(category);
        const color = getCategoryColor(category);
        const { hasBudget, percentage, overrun } = categoryBudgetProgress(total, getCategoryBudget(category));

        return (
          <button
            type="button"
            key={category}
            className={`block min-h-[46px] w-full py-2.5 text-left [@media(hover:hover)]:hover:bg-slate-50 ${
              hasBudget ? '' : 'border-b border-slate-100 last:border-0'
            }`}
            onClick={() => onCategoryClick(category)}
          >
            <span className="flex items-center gap-1 lg:max-xl:flex-wrap">
              <span className="flex min-w-0 flex-1 items-center gap-2 lg:max-xl:basis-full">
                <span data-testid="category-color" className="h-[9px] w-[9px] shrink-0 rounded-full" style={{ backgroundColor: color }} />
                <span className="text-[15px] font-medium [overflow-wrap:anywhere] max-[371px]:text-sm max-[340px]:text-[13px]">{label}</span>
              </span>
              {hasBudget && (
                <span className={`text-[13px] max-[371px]:text-xs ${overrun > 0 ? 'font-semibold text-[#c03d4b]' : 'font-medium text-slate-500'}`}>
                  {Math.round(percentage)}%
                </span>
              )}
              <span className="ml-auto min-w-[clamp(83px,32cqw,100px)] shrink-0 text-right font-semibold max-[371px]:text-[15px] max-[340px]:text-sm">
                {total.toLocaleString()}원
              </span>
            </span>
            {hasBudget && <CategoryBudgetBar label={label} color={color} percentage={percentage} />}
          </button>
        );
      })}
    </div>
  );
}
