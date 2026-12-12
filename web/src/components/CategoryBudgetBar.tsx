interface CategoryBudgetBarProps {
  label: string;
  color: string;
  percentage: number | null;
  className: string;
}

export default function CategoryBudgetBar({ label, color, percentage, className }: CategoryBudgetBarProps) {
  const track = `block overflow-hidden rounded-full ${className}`;
  if (percentage === null) return <span aria-hidden="true" className={track} />;

  const width = Math.min(percentage, 100);
  return (
    <span
      role="progressbar"
      aria-label={`${label} 예산 사용률`}
      aria-valuenow={width}
      aria-valuetext={`${Math.round(percentage)}% 사용`}
      className={track}
    >
      <span
        className="block h-full rounded-full"
        style={{ width: `${width}%`, backgroundColor: color }}
      />
    </span>
  );
}
