import CategoryBadge from '@/components/common/CategoryBadge';
import { useCategoryContext } from '@/contexts/CategoryContext';
import { categoryAccent } from '@/features/category-budget/categoryPalette';

interface SettingsCategoryPickerProps {
  value: string;
  onChange: (key: string) => void;
}

export default function SettingsCategoryPicker({ value, onChange }: SettingsCategoryPickerProps) {
  const { activeCategories } = useCategoryContext();

  return (
    <fieldset data-pwa-draft-value={value} className="min-w-0">
      <legend className="mb-2 text-sm text-slate-600">카테고리</legend>
      <div className="flex flex-wrap gap-2.5">
        {activeCategories.map(({ key, label, color }) => (
          <button
            key={key}
            type="button"
            aria-pressed={key === value}
            onClick={() => onChange(key)}
            className="max-w-full rounded-lg aria-pressed:ring-2 aria-pressed:ring-slate-700 aria-pressed:ring-offset-1"
          >
            <CategoryBadge label={label} color={categoryAccent(color)} fullName />
          </button>
        ))}
      </div>
    </fieldset>
  );
}
