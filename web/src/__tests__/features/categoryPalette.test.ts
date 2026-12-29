import {
  CATEGORY_COLOR_OPTIONS, categoryAccent, categoryBadgeStyle, selectedCategoryColor,
} from '@/features/category-budget/categoryPalette';
import { colorDistance, toOklab as measure } from '@/features/category-budget/categoryColorDistance';
import palette from '@/shared/expense-ui/categoryPalette.json';

test('빨강의 OKLab 기준 좌표와 흰색 대비를 계산한다', () => {
  const red = measure('#FF0000');
  expect(red.L).toBeCloseTo(0.62795536, 7);
  expect(red.a).toBeCloseTo(0.22486306, 7);
  expect(red.b).toBeCloseTo(0.12584630, 7);
  expect(red.whiteContrast).toBeCloseTo(3.99848, 5);
});

test('유지한 16색의 이전 이름표·색점·저장 코드는 각각 같은 새 색으로 연결된다', () => {
  for (const [old, value] of Object.entries(palette.aliases)) {
    const option = CATEGORY_COLOR_OPTIONS.find(option => option.value === value)!;
    expect(categoryBadgeStyle(old, '일반', []).backgroundColor).toBe(option.badge);
    expect(categoryAccent({ color: old, label: '일반' }, [])).toBe(option.accent);
  }
  const oldBadges = [
    '#00883F', '#008480', '#006D89', '#0472E8', '#3958A5', '#7051E9', '#A646D8', '#D92788',
    '#DC183F', '#D44035', '#9D6D00', '#6F7C00', '#965C3F', '#6D7480', '#BE5900', '#0042FF',
  ];
  expect(new Set(oldBadges.map(color => categoryBadgeStyle(color, '일반', []).backgroundColor)).size).toBe(16);
});

test('기타는 예전 회색 이름표와 흰 글씨를 사용하며 차트 색점을 거쳐도 색이 유지된다', () => {
  for (const color of ['#9CA3AF', '#7b7389', '#6D7480', '#9469B9', '#BE96C5']) {
    const label = '기타';
    const dot = categoryAccent({ color, label }, []);
    expect(dot).toBe('#9CA3AF');
    const badge = categoryBadgeStyle(color, label, []);
    expect(badge).toEqual({ backgroundColor: '#7B7389', color: '#FFFFFF' });
    expect(categoryBadgeStyle(dot, label, [])).toEqual(badge);
    expect(measure(badge.backgroundColor).whiteContrast).toBeGreaterThanOrEqual(4.5);
  }
  expect(categoryBadgeStyle('#9CA3AF', '비정기', []).backgroundColor).toBe('#9469B9');
  expect(categoryBadgeStyle('#384E92', '기타', []).backgroundColor).toBe('#444B82');
});

test('목록에서 빠진 9색과 이전 6색은 기존 이름표와 가장 가까운 새 색으로 표시한다', () => {
  const candidates = CATEGORY_COLOR_OPTIONS.map(option => measure(option.badge));
  function checkClosest(value: string, oldBadge: string) {
    const target = measure(oldBadge);
    const actual = categoryBadgeStyle(value, '일반', []).backgroundColor;
    const minimum = Math.min(...candidates.map(candidate => colorDistance(candidate, target)));
    expect(colorDistance(measure(actual), target)).toBeCloseTo(minimum, 8);
    return actual;
  }
  expect(palette.previous).toHaveLength(15);
  for (const { value, badge } of palette.previous) checkClosest(value, badge);
  checkClosest('#abcdef', '#abcdef');
});

test('식비와 고정비에 쓰인 두 파란색은 색차 0.25 이상과 명도 대비 3 이상을 유지한다', () => {
  const royal = measure(categoryBadgeStyle('#0042FF', '식비', []).backgroundColor);
  const sky = measure(categoryBadgeStyle('#60A5FA', '고정비', []).backgroundColor);
  expect(colorDistance(royal, sky)).toBeGreaterThanOrEqual(0.25);
  expect(royal.whiteContrast / sky.whiteContrast).toBeGreaterThanOrEqual(3);
});

test('저장한 16색은 흰 글자 대비 4.2 이상이고 이름표와 색점 각각 120쌍의 OKLab 거리가 0.174 이상이다', () => {
  const categories = CATEGORY_COLOR_OPTIONS.map(option => ({
    label: option.label, color: selectedCategoryColor(option),
  }));
  expect(categories).toHaveLength(16);
  const colors = categories.map(category => {
    const { label, color } = category;
    const style = categoryBadgeStyle(color, label, categories);
    expect(style.color).toBe('#FFFFFF');
    const badge = measure(style.backgroundColor);
    expect(badge.whiteContrast).toBeGreaterThanOrEqual(4.2);
    return { label, badge, dot: measure(categoryAccent(category, categories)) };
  });
  for (const kind of ['badge', 'dot'] as const) {
    const tooClose: string[] = [];
    let pairs = 0;
    colors.forEach((first, index) => {
      for (const second of colors.slice(index + 1)) {
        const distance = colorDistance(first[kind], second[kind]);
        if (!(distance >= 0.174)) tooClose.push(`${kind} ${first.label}·${second.label} ${distance}`);
        pairs++;
      }
    });
    expect(pairs).toBe(120);
    expect(tooClose).toEqual([]);
  }
});
