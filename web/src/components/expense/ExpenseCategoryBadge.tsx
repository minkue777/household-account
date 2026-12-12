import { useCategoryContext } from '@/contexts/CategoryContext';
import CategoryBadge from '@/components/common/CategoryBadge';

export default function ExpenseCategoryBadge({ category }: { category: string }) {
  const { getCategoryLabel, getCategoryColor } = useCategoryContext();
  return <CategoryBadge label={getCategoryLabel(category)} color={getCategoryColor(category)} />;
}
