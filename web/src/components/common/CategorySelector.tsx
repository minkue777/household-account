'use client';

import { Check } from 'lucide-react';
import CategoryBadge from './CategoryBadge';
import { useCategoryContext } from '@/contexts/CategoryContext';
import { categoryAccent } from '@/features/category-budget/categoryPalette';

interface CategorySelectorProps {
  value: string;
  onChange: (category: string) => void;
  size?: 'sm' | 'md';
}

/**
 * 카테고리 선택 UI 컴포넌트
 * size='sm': 분할 모달 등 좁은 공간용 (가로 나열)
 * size='md': 지출 추가·수정용 (전체 이름표)
 */
export default function CategorySelector({
  value,
  onChange,
  size = 'md',
}: CategorySelectorProps) {
  const { activeCategories, isLoading } = useCategoryContext();

  if (isLoading) {
    return (
      <div aria-busy="true" className="flex flex-wrap gap-2.5">
        {[1, 2, 3, 4, 5].map((i) => (
          <div
            key={i}
            className={`w-16 animate-pulse rounded-lg bg-slate-100 ${size === 'md' ? 'h-10' : 'h-8'}`}
          />
        ))}
      </div>
    );
  }

  if (size === 'sm') {
    return (
      <div data-pwa-draft-value={value} className="flex flex-wrap gap-2">
        {activeCategories.map((cat) => (
          <button
            key={cat.key}
            type="button"
            aria-pressed={value === cat.key}
            onClick={() => onChange(cat.key)}
            className={`flex items-center gap-1.5 px-2 py-1 rounded-lg border transition-colors text-xs ${
              value === cat.key
                ? 'border-blue-500 bg-blue-50'
                : 'border-slate-200 hover:border-slate-300'
            }`}
          >
            <div
              className="w-3 h-3 rounded-full"
              style={{ backgroundColor: categoryAccent(cat.color) }}
            />
            <span className="text-slate-700">{cat.label}</span>
          </button>
        ))}
      </div>
    );
  }

  return (
    <div data-pwa-draft-value={value} className="flex flex-wrap gap-2.5">
      {activeCategories.map(({ key, label, color }) => (
        <button
          key={key}
          type="button"
          aria-pressed={value === key}
          onClick={() => onChange(key)}
          className="relative max-w-full rounded-lg focus-visible:outline-offset-4 aria-pressed:ring-2 aria-pressed:ring-slate-700"
        >
          <CategoryBadge label={label} color={categoryAccent(color)} fullName />
          {value === key && (
            <Check aria-hidden strokeWidth={3} className="absolute right-0 -top-1.5 h-4 w-4 rounded-full bg-slate-700 p-0.5 text-white" />
          )}
        </button>
      ))}
    </div>
  );
}
