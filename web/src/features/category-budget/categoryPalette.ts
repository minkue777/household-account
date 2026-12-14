import palette from '@/shared/expense-ui/categoryPalette.json';

// 웹과 Android 퀵에딧이 같은 저장값(value), 색점(accent), 이름표(badge)를 사용합니다.
export const CATEGORY_COLOR_OPTIONS = palette.options;
export const PREVIOUS_CATEGORY_COLORS = palette.previous;

type ColorOption = typeof CATEGORY_COLOR_OPTIONS[number];
const byColor = new Map<string, ColorOption>();
for (const option of [...CATEGORY_COLOR_OPTIONS, ...PREVIOUS_CATEGORY_COLORS]) {
  byColor.set(option.value, option);
  byColor.set(option.badge, option);
  if (option.accent) byColor.set(option.accent, option);
}

// 이름표 색을 직접 고를 수 없던 시기에 저장된 조합에만 예전 표시 규칙을 적용한다.
const legacy = new Map(Object.entries(palette.legacy));
const legacyValues = new Set(Array.from(legacy.values(), rule => rule.value));

// 기존 자동 보정과 같은 저장값이 될 때만 직접 선택한 이름표의 HEX로 구별한다.
export function selectedCategoryColor(option: ColorOption) {
  return legacyValues.has(option.value) ? option.badge : option.value;
}

type CategoryColor = { label: string; color: string };

// 예전 조합은 점·차트와 이름표가 같은 팔레트 항목을 사용한다.
function displayOption(color: string, label: string, activeCategories: readonly CategoryColor[]) {
  const key = color.toUpperCase();
  const option = byColor.get(key);
  const rule = legacy.get(label);
  if (rule && option?.value === rule.value && key !== option.badge) {
    const stored = activeCategories.find(c => c.label === label)?.color.toUpperCase();
    const matches = (name: string) => {
      const pair = legacy.get(name);
      const other = activeCategories.find(c => c.label === name)?.color.toUpperCase();
      return pair && other && (other === pair.badge || byColor.get(other)?.value === pair.value);
    };
    if (stored === rule.value && rule.requires.every(matches)) return byColor.get(rule.badge);
  }
  return option;
}

export function categoryAccent({ color, label }: CategoryColor, activeCategories: readonly CategoryColor[]) {
  const option = displayOption(color, label, activeCategories);
  return option?.accent ?? option?.value ?? color;
}

export function categoryBadgeStyle(color: string, label: string, activeCategories: readonly CategoryColor[]) {
  const option = displayOption(color, label, activeCategories);
  return {
    backgroundColor: option?.badge ?? `color-mix(in srgb, ${color} 42%, black)`,
    color: '#FFFFFF',
  };
}
