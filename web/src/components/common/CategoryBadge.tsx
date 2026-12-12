import { categoryBadgeBackground } from '@/features/category-budget/categoryPalette';

interface CategoryBadgeProps {
  label: string;
  color: string;
  fullName?: boolean;
}

export default function CategoryBadge({ label, color, fullName = false }: CategoryBadgeProps) {
  return (
    <span
      title={label}
      role="img"
      aria-label={label}
      className={`grid shrink-0 place-items-center bg-slate-700 text-center font-[660] tracking-[-0.025em] text-white ${
        fullName
          ? 'min-h-10 rounded-lg px-3 py-2 text-[13px] leading-5 [overflow-wrap:anywhere]'
          : 'h-[25px] w-[37px] whitespace-nowrap rounded-[5px] text-xs leading-[1.15]'
      }`}
      style={{ backgroundColor: categoryBadgeBackground(color) }}
    >
      {fullName ? label : Array.from(label).slice(0, 2).join('')}
    </span>
  );
}
