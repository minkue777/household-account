interface CategoryBudgetBarProps {
  label: string;
  color: string;
  percentage: number;
}

export default function CategoryBudgetBar({ label, color, percentage }: CategoryBudgetBarProps) {
  const width = Math.min(percentage, 100);
  return (
    <span
      role="progressbar"
      aria-label={`${label} 예산 사용률`}
      aria-valuenow={width}
      aria-valuetext={`${Math.round(percentage)}% 사용`}
      className="mt-[7px] block h-1 overflow-hidden rounded-full bg-slate-100"
    >
      <span
        className="block h-full rounded-full"
        style={{ width: `${width}%`, backgroundColor: percentage > 100 ? '#ef6874' : color }}
      />
    </span>
  );
}
