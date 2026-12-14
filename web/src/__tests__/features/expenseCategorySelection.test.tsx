import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import CategorySelector from '@/components/common/CategorySelector';
import cases from '../fixtures/expense-ui/categories.json';

let mockCategories: { key: string; label: string; color: string }[];
jest.mock('@/contexts/CategoryContext', () => ({
  useCategoryContext: () => ({ activeCategories: mockCategories, isLoading: false }),
}));

function Selector({ size }: { size: 'md' | 'sm' }) {
  const [selected, select] = useState(mockCategories[0].key);
  return <CategorySelector size={size} value={selected} onChange={select} />;
}

describe.each([
  { size: 'md', form: '지출 추가·수정', borderColor: '#BE123C', backgroundColor: '#FFF1F2' },
  { size: 'sm', form: '지출 분리', borderColor: '#3B82F6', backgroundColor: '#EFF6FF' },
] as const)('$form 카테고리 선택', ({ size, borderColor, backgroundColor }) => {
  test.each(cases)('퀵에딧 공통 색점 · $name', ({ categories }) => {
    mockCategories = categories.map(({ label, color }, i) => ({ key: `category-${i}`, label, color }));
    render(<Selector size={size} />);
    const choices = screen.getAllByRole('button');
    expect(choices).toHaveLength(categories.length);
    choices.forEach((button, i) => {
      expect(button).toHaveAccessibleName(categories[i].label);
      const dot = () => button.querySelector('span[aria-hidden="true"]');
      expect(dot()).toHaveStyle({ backgroundColor: categories[i].dot });
      fireEvent.click(button);
      expect(screen.getByRole('button', { pressed: true })).toBe(button);
      expect(button).toHaveStyle({ borderColor, backgroundColor });
      expect(dot()).toHaveStyle({ backgroundColor: categories[i].dot });
      expect(button.querySelector('svg')).toBeNull();
    });
  });
});
