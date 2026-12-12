// value는 저장된 색입니다. 비슷한 색은 화면에서만 accent로 구분합니다.
export const CATEGORY_COLOR_OPTIONS = [
  { value: '#4ADE80', label: '초록', ink: '#106647' },
  { value: '#F472B6', label: '분홍', ink: '#9E3869' },
  { value: '#60A5FA', label: '하늘', ink: '#225996' },
  { value: '#FBBF24', label: '황금색', ink: '#8A5103' },
  { value: '#9CA3AF', label: '회색', ink: '#525867' },
  { value: '#A78BFA', label: '보라', ink: '#6243A1' },
  { value: '#2563EB', label: '파랑', ink: '#1745AA' },
  { value: '#2DD4BF', label: '청록', accent: '#16BACA', ink: '#00667B' },
  { value: '#F87171', label: '산호색', accent: '#F8794D', ink: '#AB400D' },
  { value: '#818CF8', label: '남색', accent: '#4853A6', ink: '#34387E' },
  { value: '#34D399', label: '짙은 청록', accent: '#0D9188', ink: '#005062' },
  { value: '#DC2626', label: '진빨강', ink: '#9A1236' },
  { value: '#FDBA74', label: '살구', ink: '#91471E' },
  { value: '#BEF264', label: '연두', ink: '#46650B' },
  { value: '#67E8F9', label: '밝은 청록', ink: '#006778' },
  { value: '#CBAA91', label: '베이지', ink: '#664234' },
];

const accents = new Map(CATEGORY_COLOR_OPTIONS.map(({ value, accent }) => [value, accent ?? value]));
const inks = new Map(CATEGORY_COLOR_OPTIONS.map(({ value, accent, ink }) => [accent ?? value, ink]));

export function categoryAccent(value: string) {
  return accents.get(value.toUpperCase()) ?? value;
}

export function categoryInk(accent: string) {
  return inks.get(accent.toUpperCase()) ?? '#334155';
}
