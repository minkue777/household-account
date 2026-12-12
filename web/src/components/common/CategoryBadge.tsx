import { categoryInk } from '@/features/category-budget/categoryPalette';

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
      className={`relative grid shrink-0 place-items-center bg-slate-50 font-[660] tracking-[-0.025em] ${
        fullName
          ? 'min-h-10 rounded-lg py-2 pl-3.5 pr-3 text-[13px] leading-5 [overflow-wrap:anywhere]'
          : 'h-[25px] w-[37px] whitespace-nowrap rounded-[5px] pl-0.5 text-xs leading-[1.15]'
      }`}
      style={{ backgroundColor: `color-mix(in srgb, ${color} 12%, white)`, color: categoryInk(color) }}
    >
      <span
        aria-hidden="true"
        data-testid="category-color"
        className={`absolute left-0 w-[3px] rounded-full ${fullName ? 'inset-y-1' : 'inset-y-0.5'}`}
        style={{ backgroundColor: color }}
      />
      {fullName ? label : Array.from(label).slice(0, 2).join('')}
    </span>
  );
}
