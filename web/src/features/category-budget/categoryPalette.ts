// value는 기존 저장값, accent는 점·차트의 표시색, badge는 흰 글씨 이름표의 배경색입니다.
export const CATEGORY_COLOR_OPTIONS = [
  { value: '#4ADE80', label: '초록', badge: '#168647' },
  { value: '#2DD4BF', label: '청록', accent: '#16BACA', badge: '#008277' },
  { value: '#34D399', label: '짙은 청록', accent: '#066B80', badge: '#00536A' },
  { value: '#60A5FA', label: '하늘', badge: '#2577C7' },
  { value: '#384E92', label: '네이비', badge: '#384E92' },
  { value: '#A78BFA', label: '보라', badge: '#6033BA' },
  { value: '#9156C3', label: '자수정', badge: '#9156C3' },
  { value: '#F472B6', label: '분홍', badge: '#C8418B' },
  { value: '#DC2626', label: '진빨강', badge: '#B91D2D' },
  { value: '#F87171', label: '산호색', accent: '#F8794D', badge: '#C74C43' },
  { value: '#BE5900', label: '귤색', badge: '#BE5900' },
  { value: '#FBBF24', label: '노랑', accent: '#ECD400', badge: '#A16A00' },
  { value: '#807400', label: '올리브', badge: '#807400' },
  { value: '#704329', label: '코코아 브라운', badge: '#704329' },
  { value: '#9CA3AF', label: '회색', badge: '#6D7480' },
];

// 새 선택지에서 제외해도 과거 거래와 현재 설정의 원래 색은 보존한다.
export const PREVIOUS_CATEGORY_COLORS = [
  { value: '#2563EB', label: '파랑', badge: '#255BD6' },
  { value: '#818CF8', label: '남색', accent: '#4853A6', badge: '#5964D4' },
  { value: '#FDBA74', label: '살구', badge: '#A4631B' },
  { value: '#BEF264', label: '연두', badge: '#617B24' },
  { value: '#67E8F9', label: '밝은 청록', badge: '#057F91' },
  { value: '#CBAA91', label: '베이지', badge: '#8E6D54' },
];

type ColorOption = typeof CATEGORY_COLOR_OPTIONS[number];
const byColor = new Map<string, ColorOption>();
for (const option of [...CATEGORY_COLOR_OPTIONS, ...PREVIOUS_CATEGORY_COLORS]) {
  byColor.set(option.value, option);
  byColor.set(option.badge, option);
  if (option.accent) byColor.set(option.accent, option);
}

// 이름표 색을 직접 고를 수 없던 시기에 저장된 조합에만 예전 표시 규칙을 적용한다.
const legacy = new Map([
  ['식비', { value: '#FBBF24', badge: '#BE5900', requires: ['외식/배달'] }],
  ['외식/배달', { value: '#CBAA91', badge: '#704329', requires: ['식비'] }],
  ['비상금', { value: '#F87171', badge: '#807400', requires: ['식비', '외식/배달'] }],
  ['간식/커피', { value: '#A78BFA', badge: '#9156C3', requires: ['여행'] }],
  ['여행', { value: '#818CF8', badge: '#384E92', requires: ['간식/커피'] }],
]);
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
