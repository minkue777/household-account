'use client';

import { memo, useMemo } from 'react';
import type { Category, Expense } from '@/types/expense';
import { useCategoryContext } from '@/contexts/CategoryContext';
import { categoryBudgetProgress } from '@/features/category-budget/monthlyBudget';
import CategoryBudgetBar from './CategoryBudgetBar';

interface CategorySummaryProps {
  expenses: Expense[];
  onCategoryIntent?: () => void;
  onCategoryClick: (category: Category) => void;
  ledgerLoading?: boolean;
}

export default memo(function CategorySummary({
  expenses,
  onCategoryIntent,
  onCategoryClick,
  ledgerLoading = false,
}: CategorySummaryProps) {
  const { categories, isLoading, getCategoryLabel, getCategoryColor, getCategoryBudget } = useCategoryContext();

  const categorySummary = useMemo(() => {
    const totals = new Map<Category, number>();
    for (const { category, amount } of expenses) {
      totals.set(category, (totals.get(category) ?? 0) + amount);
    }

    const budgeted: [Category, number][] = [];
    const unbudgeted: [Category, number][] = [];
    for (const { key, isActive, budget } of categories) {
      const total = totals.get(key);
      if (total === undefined) continue;
      const group = isActive && budget !== null ? budgeted : unbudgeted;
      group.push([key, total]);
      totals.delete(key);
    }
    // 설정 목록에서 찾을 수 없는 과거 지출도 마지막에 표시한다.
    return budgeted.concat(unbudgeted, Array.from(totals));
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
            className="block w-full pb-2 pt-[7px] text-left last:pb-[5px] [@media(hover:hover)]:hover:bg-slate-50"
            onPointerDown={onCategoryIntent}
            onFocus={onCategoryIntent}
            onClick={() => onCategoryClick(category)}
          >
            <span className="flex items-center gap-[5px] leading-[21px] lg:max-xl:flex-wrap">
              <span className="flex min-w-0 flex-1 items-center gap-2 text-[14px] font-[540] text-slate-700 lg:max-xl:basis-full [@container(max-width:277px)]:text-[13px]">
                <span data-testid="category-color" className="h-3 w-3 shrink-0 rounded-full" style={{ backgroundColor: color }} />
                <span className="[overflow-wrap:anywhere]">{label}</span>
              </span>
              <span className="ml-auto shrink-0 text-[15px] font-[640] tracking-tight [@container(max-width:277px)]:text-[14px]">
                {total.toLocaleString()}원
              </span>
              {hasBudget ? (
                <span className="min-w-[41px] shrink-0 text-right text-[12px] font-[520] tracking-[-0.01em] text-slate-500">
                  ({Math.round(percentage)}%)
                </span>
              ) : (
                <span className="w-[41px] shrink-0 pr-px text-right text-[13px] font-[480] text-slate-400" aria-hidden="true">—</span>
              )}
            </span>
            <CategoryBudgetBar
              label={label}
              color={overrun > 0 ? '#ef5461' : color}
              percentage={hasBudget ? percentage : null}
              className="mt-1.5 h-1.5 bg-[#eff2f7]"
            />
            {overrun > 0 && (
              <span className="mt-[5px] flex items-center justify-end gap-1 text-xs font-[570] text-[#c53846]">
                <svg aria-hidden="true" className="h-3 w-3 shrink-0" fill="currentColor" viewBox="0 0 20 20">
                  <path fillRule="evenodd" d="M8.257 3.099c.765-1.36 2.722-1.36 3.486 0l5.58 9.92c.75 1.334-.213 2.98-1.742 2.98H4.42c-1.53 0-2.493-1.646-1.743-2.98l5.58-9.92zM11 13a1 1 0 11-2 0 1 1 0 012 0zm-1-8a1 1 0 00-1 1v3a1 1 0 002 0V6a1 1 0 00-1-1z" />
                </svg>
                {overrun.toLocaleString()}원 초과
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
});
