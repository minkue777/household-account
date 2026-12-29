import palette from '@/shared/expense-ui/categoryPalette.json';
import { colorDistance, toOklab } from './categoryColorDistance';

// 웹과 Android 퀵에딧이 저장값(value·storedBadge), 색점(accent), 이름표(badge)를 공유합니다.
export const CATEGORY_COLOR_OPTIONS = palette.options;

type ColorOption = {
  value: string;
  label: string;
  badge: string;
  accent?: string;
  storedBadge?: string;
};
const byColor = new Map<string, ColorOption>();
const allOptions: ColorOption[] = [...CATEGORY_COLOR_OPTIONS, ...palette.previous];
for (const option of allOptions) {
  byColor.set(option.value, option);
  byColor.set(option.badge, option);
  if (option.storedBadge) byColor.set(option.storedBadge, option);
  if (option.accent) byColor.set(option.accent, option);
}
for (const [oldBadge, value] of Object.entries(palette.aliases)) {
  byColor.set(oldBadge, byColor.get(value)!);
}

// 이전 항목의 원래 식별자는 짝을 판정할 때까지 보존합니다.
const candidates = CATEGORY_COLOR_OPTIONS.map(option => ({ option, point: toOklab(option.badge) }));
const previous = new Map<string, ColorOption>();
function nearest(hex: string): ColorOption {
  const target = toOklab(hex);
  let best = candidates[0];
  let distance = Infinity;
  for (const candidate of candidates) {
    const next = colorDistance(candidate.point, target);
    if (next < distance) {
      best = candidate;
      distance = next;
    }
  }
  return best.option;
}
for (const option of palette.previous) previous.set(option.value, nearest(option.badge));

// 이름표 색을 직접 고를 수 없던 시기에 저장된 조합에만 예전 표시 규칙을 적용한다.
const legacy = new Map(Object.entries(palette.legacy));
const legacyValues = new Set(Array.from(legacy.values(), rule => rule.value));

// 직접 선택을 구분하던 이전 이름표 값은 구버전 앱도 읽을 수 있도록 유지합니다.
export function selectedCategoryColor(option: ColorOption) {
  return legacyValues.has(option.value) ? option.storedBadge ?? option.badge : option.value;
}

type CategoryColor = { label: string; color: string };

// 기본 '기타'에만 이전 회색을 적용하고, 다른 항목에서 선택한 회보라는 유지합니다.
export function categorySwatch(option: ColorOption, label: string) {
  const other = palette.otherCategory;
  return label === other.category && option.value === other.value ? other : option;
}

// 예전 조합은 점·차트와 이름표가 같은 팔레트 항목을 사용한다.
export function displayOption(color: string, label: string, activeCategories: readonly CategoryColor[]) {
  const key = color.toUpperCase();
  const option = byColor.get(key);
  const rule = legacy.get(label);
  if (rule && key === rule.value) {
    const stored = (name: string) => activeCategories.find(c => c.label === name)?.color.toUpperCase();
    const matches = (name: string) => {
      const pair = legacy.get(name);
      const other = byColor.get(stored(name) ?? '');
      return pair && other && (other === byColor.get(pair.badge) || other.value === pair.value);
    };
    if (stored(label) === rule.value && rule.requires.every(matches)) return byColor.get(rule.badge);
  }
  if (option) return categorySwatch(previous.get(option.value) ?? option, label);
  if (/^#[0-9A-F]{6}$/.test(key)) return categorySwatch(nearest(key), label);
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
