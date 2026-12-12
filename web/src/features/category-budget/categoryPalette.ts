// value는 저장값, accent는 점·차트의 표시색, badge는 흰 글씨를 받치는 이름표 배경색입니다.
export const CATEGORY_COLOR_OPTIONS = [
  { value: '#4ADE80', label: '초록', badge: '#047948' },
  { value: '#F472B6', label: '분홍', badge: '#BB207F' },
  { value: '#60A5FA', label: '하늘', badge: '#0967BA' },
  { value: '#FBBF24', label: '황금색', badge: '#926600' },
  { value: '#9CA3AF', label: '회색', badge: '#4C515B' },
  { value: '#A78BFA', label: '보라', badge: '#783BC4' },
  { value: '#2563EB', label: '파랑', badge: '#103C9D' },
  { value: '#2DD4BF', label: '청록', accent: '#16BACA', badge: '#006F87' },
  { value: '#F87171', label: '산호색', accent: '#F8794D', badge: '#BD3F07' },
  { value: '#818CF8', label: '남색', accent: '#4853A6', badge: '#303476' },
  { value: '#34D399', label: '짙은 청록', accent: '#0D9188', badge: '#00554F' },
  { value: '#DC2626', label: '진빨강', badge: '#A80A2B' },
  { value: '#FDBA74', label: '살구', badge: '#A5503F' },
  { value: '#BEF264', label: '연두', badge: '#556C0A' },
  { value: '#67E8F9', label: '밝은 청록', badge: '#077975' },
  { value: '#CBAA91', label: '베이지', badge: '#70412D' },
];

const accents = new Map(CATEGORY_COLOR_OPTIONS.map(({ value, accent }) => [value, accent ?? value]));
const badgeBackgrounds = new Map(CATEGORY_COLOR_OPTIONS.map(({ value, accent, badge }) => [accent ?? value, badge]));

export function categoryAccent(value: string) {
  return accents.get(value.toUpperCase()) ?? value;
}

export function categoryBadgeBackground(accent: string) {
  return badgeBackgrounds.get(accent.toUpperCase()) ?? `color-mix(in srgb, ${accent} 42%, black)`;
}
