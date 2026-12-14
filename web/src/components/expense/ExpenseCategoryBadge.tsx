import { useCategoryContext } from '@/contexts/CategoryContext';
import CategoryBadge from '@/components/common/CategoryBadge';

export default function ExpenseCategoryBadge({ category }: { category: string }) {
  const { getCategoryLabel, getCategoryColor } = useCategoryContext();
  return <CategoryBadge label={getCategoryLabel(category)} color={getCategoryColor(category)} />;
}

export function IncomeBadge() {
  return (
    <span className="grid h-[25px] w-[37px] shrink-0 place-items-center rounded-[5px] bg-[#096147] text-xs font-semibold text-white">
      수입
    </span>
  );
}
