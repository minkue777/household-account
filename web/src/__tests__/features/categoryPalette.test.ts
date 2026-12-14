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

test('이전 15색은 겹치지 않으며 목록에서 빠진 6색도 기존 이름표와 가장 가까운 색을 쓴다', () => {
  const oldBadges = [...Object.keys(palette.aliases), '#BE5900'];
  const mapped = new Set<string>();
  const candidates = CATEGORY_COLOR_OPTIONS.map(option => measure(option.badge));
  function checkClosest(value: string, oldBadge: string) {
    const target = measure(oldBadge);
    const actual = categoryBadgeStyle(value, '일반', []).backgroundColor;
    const minimum = Math.min(...candidates.map(candidate => colorDistance(candidate, target)));
    expect(colorDistance(measure(actual), target)).toBeCloseTo(minimum, 8);
    return actual;
  }
  for (const badge of oldBadges) {
    const selected = checkClosest(badge, badge);
    const value = palette.aliases[badge as keyof typeof palette.aliases] ?? badge;
    expect(categoryBadgeStyle(value, '일반', []).backgroundColor).toBe(selected);
    mapped.add(selected);
  }
  expect(mapped.size).toBe(15);
  expect(palette.previous).toHaveLength(6);
  for (const { value, badge } of palette.previous) checkClosest(value, badge);
  checkClosest('#abcdef', '#abcdef');
});

test('저장한 25색은 흰 글자 대비 4.5 이상이고 이름표와 색점 각각 300쌍의 OKLab 거리가 0.11 이상이다', () => {
  const categories = CATEGORY_COLOR_OPTIONS.map(option => ({
    label: option.label, color: selectedCategoryColor(option),
  }));
  expect(categories).toHaveLength(25);
  const colors = categories.map(category => {
    const { label, color } = category;
    const style = categoryBadgeStyle(color, label, categories);
    expect(style.color).toBe('#FFFFFF');
    const badge = measure(style.backgroundColor);
    expect(badge.whiteContrast).toBeGreaterThanOrEqual(4.5);
    return { label, badge, dot: measure(categoryAccent(category, categories)) };
  });
  for (const kind of ['badge', 'dot'] as const) {
    const tooClose: string[] = [];
    let pairs = 0;
    colors.forEach((first, index) => {
      for (const second of colors.slice(index + 1)) {
        const distance = colorDistance(first[kind], second[kind]);
        if (!(distance >= 0.11)) tooClose.push(`${kind} ${first.label}·${second.label} ${distance}`);
        pairs++;
      }
    });
    expect(pairs).toBe(300);
    expect(tooClose).toEqual([]);
  }
});
