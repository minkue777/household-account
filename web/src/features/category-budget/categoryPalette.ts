// value는 저장값, accent는 점·차트의 표시색, badge는 흰 글씨 이름표의 배경색입니다.
export const CATEGORY_COLOR_OPTIONS = [
  { value: '#4ADE80', label: '초록', badge: '#168647' },
  { value: '#F472B6', label: '분홍', badge: '#C8418B' },
  { value: '#60A5FA', label: '하늘', badge: '#2577C7' },
  { value: '#FBBF24', label: '노랑', accent: '#ECD400', badge: '#E6CA00', outline: '#665200' },
  { value: '#9CA3AF', label: '회색', badge: '#6D7480' },
  { value: '#A78BFA', label: '보라', badge: '#825DD3' },
  { value: '#2563EB', label: '파랑', badge: '#255BD6' },
  { value: '#2DD4BF', label: '청록', accent: '#16BACA', badge: '#008277' },
  { value: '#F87171', label: '산호색', accent: '#F8794D', badge: '#C74C43' },
  { value: '#818CF8', label: '남색', accent: '#4853A6', badge: '#5964D4' },
  { value: '#34D399', label: '짙은 청록', accent: '#0D9188', badge: '#007854' },
  { value: '#DC2626', label: '진빨강', badge: '#B91D2D' },
  { value: '#FDBA74', label: '살구', badge: '#A4631B' },
  { value: '#BEF264', label: '연두', badge: '#617B24' },
  { value: '#67E8F9', label: '밝은 청록', badge: '#057F91' },
  { value: '#CBAA91', label: '베이지', badge: '#8E6D54' },
];

const accents = new Map(CATEGORY_COLOR_OPTIONS.map(({ value, accent }) => [value, accent ?? value]));
const badges = new Map(CATEGORY_COLOR_OPTIONS.map(option => [option.accent ?? option.value, option]));

export function categoryAccent(value: string) {
  return accents.get(value.toUpperCase()) ?? value;
}

export function categoryBadgeStyle(accent: string, shape: 'label' | 'circle' = 'label') {
  const option = badges.get(accent.toUpperCase());
  return {
    backgroundColor: shape === 'circle' ? accent : option?.badge ?? `color-mix(in srgb, ${accent} 42%, black)`,
    color: '#FFFFFF',
    // 밝은 노랑 위에서만 획의 바깥쪽을 받쳐 흰 글자의 두께를 유지합니다.
    ...(option?.outline && { WebkitTextStroke: `1.2px ${option.outline}`, paintOrder: 'stroke fill' }),
  };
}
