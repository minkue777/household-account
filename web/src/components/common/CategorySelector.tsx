'use client';

import { useCategoryContext } from '@/contexts/CategoryContext';
import { categoryAccent } from '@/features/category-budget/categoryPalette';
import palette from '@/shared/expense-ui/categoryPalette.json';

interface CategorySelectorProps {
  value: string;
  onChange: (category: string) => void;
  size?: 'sm' | 'md';
  tone?: 'rose' | 'emerald';
}

/**
 * 카테고리 선택 UI 컴포넌트
 * size='sm': 분할 모달 등 좁은 공간용 (가로 나열)
 * size='md': 지출 추가·수정용 (같은 너비의 선택 칸)
 */
export default function CategorySelector({
  value,
  onChange,
  size = 'md',
  tone = 'rose',
}: CategorySelectorProps) {
  const { activeCategories, isLoading } = useCategoryContext();
  const compact = size === 'sm';
  const selectedStyle = compact ? palette.selection.compact : tone === 'emerald'
    ? { borderColor: '#087657', backgroundColor: '#ecfdf5' }
    : palette.selection.regular;
  const layout = compact
    ? 'flex flex-wrap gap-2'
    : 'grid auto-rows-max grid-cols-[repeat(auto-fill,minmax(min(100%,5.5rem),1fr))] gap-1.5';

  if (isLoading) {
    return (
      <div aria-busy="true" className={layout}>
        {[1, 2, 3, 4, 5].map((i) => (
          <div
            key={i}
            className={`animate-pulse rounded-lg bg-slate-100 ${compact ? 'h-8 w-16' : 'h-11'}`}
          />
        ))}
      </div>
    );
  }

  return (
    <div data-pwa-draft-value={value} className={layout}>
      {activeCategories.map(({ key, label, color }) => (
        <button
          key={key}
          type="button"
          aria-pressed={value === key}
          style={value === key ? selectedStyle : undefined}
          onClick={() => onChange(key)}
          className={`flex items-center gap-1.5 border border-slate-200 text-left focus-visible:outline-offset-2 ${
            compact
              ? 'rounded-lg px-2 py-1 text-xs text-slate-700 transition-colors hover:border-slate-300'
              : `min-h-11 rounded-[10px] py-1.5 pl-2 pr-[3px] text-[15px] font-[590] leading-[19px] tracking-[-.03em] text-slate-800
                 ${tone === 'emerald' ? 'aria-pressed:text-emerald-800' : 'aria-pressed:text-rose-800'} aria-pressed:shadow-[inset_0_0_0_0.5px_currentColor]`
          }`}
        >
          <span
            aria-hidden
            className={`shrink-0 rounded-full ${compact ? 'size-3' : 'size-2.5'}`}
            style={{ backgroundColor: categoryAccent({ color, label }, activeCategories) }}
          />
          <span className="break-keep [overflow-wrap:anywhere]">{label}</span>
        </button>
      ))}
    </div>
  );
}
