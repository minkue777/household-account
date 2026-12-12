import { useCategoryContext } from '@/contexts/CategoryContext';
import { categoryInk } from '@/features/category-budget/categoryPalette';

export default function ExpenseCategoryBadge({ category }: { category: string }) {
  const { getCategoryLabel, getCategoryColor } = useCategoryContext();
  const label = getCategoryLabel(category);
  const color = getCategoryColor(category);

  return (
    <span
      title={label}
      role="img"
      aria-label={label}
      className="relative grid h-[25px] w-[37px] shrink-0 place-items-center whitespace-nowrap rounded-[5px] bg-slate-50 pl-0.5 text-xs font-[660] leading-[1.15] tracking-[-0.025em]"
      style={{ backgroundColor: `color-mix(in srgb, ${color} 12%, white)`, color: categoryInk(color) }}
    >
      <span
        aria-hidden="true"
        data-testid="category-color"
        className="absolute inset-y-0.5 left-0 w-[3px] rounded-full"
        style={{ backgroundColor: color }}
      />
      {Array.from(label).slice(0, 2).join('')}
    </span>
  );
}
