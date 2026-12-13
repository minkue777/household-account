import { categoryBadgeStyle } from '@/features/category-budget/categoryPalette';
import { useCategoryContext } from '@/contexts/CategoryContext';

interface CategoryBadgeProps {
  label: string;
  color: string;
  fullName?: boolean;
  round?: boolean;
}

export default function CategoryBadge({ label, color, fullName = false, round = false }: CategoryBadgeProps) {
  const { activeCategories } = useCategoryContext();
  const style = categoryBadgeStyle(color, label, activeCategories);
  const shortName = Array.from(label).slice(0, 2).join('');
  if (round) {
    return (
      <span
        aria-hidden="true"
        className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-sm font-semibold ring-2 ring-white/75"
        style={style}
      >
        {shortName}
      </span>
    );
  }
  return (
    <span
      title={label}
      role="img"
      aria-label={label}
      className={`grid shrink-0 place-items-center bg-slate-700 text-center font-[660] tracking-[-0.025em] ${
        fullName
          ? 'min-h-10 rounded-lg px-3 py-2 text-[13px] leading-5 [overflow-wrap:anywhere]'
          : 'h-[25px] w-[37px] whitespace-nowrap rounded-[5px] text-xs leading-[1.15]'
      }`}
      style={style}
    >
      {fullName ? label : shortName}
    </span>
  );
}
