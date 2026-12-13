// value는 저장값, accent는 점·차트의 표시색, badge는 흰 글씨 이름표의 배경색입니다.
export const CATEGORY_COLOR_OPTIONS = [
  { value: '#4ADE80', label: '초록', badge: '#168647' },
  { value: '#F472B6', label: '분홍', badge: '#C8418B' },
  { value: '#60A5FA', label: '하늘', badge: '#2577C7' },
  { value: '#FBBF24', label: '노랑', accent: '#ECD400', badge: '#8C7500' },
  { value: '#9CA3AF', label: '회색', badge: '#6D7480' },
  { value: '#A78BFA', label: '보라', badge: '#825DD3' },
  { value: '#2563EB', label: '파랑', badge: '#255BD6' },
  { value: '#2DD4BF', label: '청록', accent: '#16BACA', badge: '#008277' },
  { value: '#F87171', label: '산호색', accent: '#F8794D', badge: '#C74C43' },
  { value: '#818CF8', label: '남색', accent: '#4853A6', badge: '#5964D4' },
  { value: '#34D399', label: '짙은 청록', accent: '#066B80', badge: '#00536A' },
  { value: '#DC2626', label: '진빨강', badge: '#B91D2D' },
  { value: '#FDBA74', label: '살구', badge: '#A4631B' },
  { value: '#BEF264', label: '연두', badge: '#617B24' },
  { value: '#67E8F9', label: '밝은 청록', badge: '#057F91' },
  { value: '#CBAA91', label: '베이지', badge: '#8E6D54' },
];

const accents = new Map(CATEGORY_COLOR_OPTIONS.map(({ value, accent }) => [value, accent ?? value]));
const badges = new Map(CATEGORY_COLOR_OPTIONS.map(({ value, accent, badge }) => [accent ?? value, badge]));

export function categoryAccent(value: string) {
  return accents.get(value.toUpperCase()) ?? value;
}

// 비슷한 색을 함께 쓰는 경우에만 이름표를 구분한다. 저장색과 차트는 그대로 둔다.
export function categoryBadgeStyle(
  accent: string,
  label: string,
  activeCategories: readonly { label: string; color: string }[],
) {
  const key = accent.toUpperCase();
  const hasCategory = (name: string, color: string) =>
    activeCategories.some(c => c.label === name && c.color.toUpperCase() === color);
  let backgroundColor = badges.get(key) ?? `color-mix(in srgb, ${accent} 42%, black)`;
  if (label === '식비' && key === categoryAccent('#FBBF24')
      && hasCategory('외식/배달', '#CBAA91')) {
    backgroundColor = '#BE5900';
  }
  if (label === '외식/배달' && key === categoryAccent('#CBAA91')
      && hasCategory('식비', '#FBBF24')) {
    backgroundColor = '#704329';
  }
  if (label === '비상금' && key === categoryAccent('#F87171')
      && hasCategory('식비', '#FBBF24') && hasCategory('외식/배달', '#CBAA91')) {
    backgroundColor = '#807400';
  }
  if (label === '간식/커피' && key === categoryAccent('#A78BFA')
      && hasCategory('여행', '#818CF8')) {
    backgroundColor = '#9156C3';
  }
  if (label === '여행' && key === categoryAccent('#818CF8')
      && hasCategory('간식/커피', '#A78BFA')) {
    backgroundColor = '#384E92';
  }
  return {
    backgroundColor,
    color: '#FFFFFF',
  };
}
