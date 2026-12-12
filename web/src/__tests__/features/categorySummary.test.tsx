import { fireEvent, render, screen } from '@testing-library/react';
import CategorySummary from '@/components/CategorySummary';

const mockCategories = [
  { key: '기타', budget: null, isActive: true },
  { key: '교통', budget: 30_000, isActive: true },
  { key: '고정', budget: null, isActive: true },
  { key: '간식', budget: 0, isActive: true },
  { key: '생활', budget: 10_000, isActive: true },
  { key: '여행', budget: 20_000, isActive: true },
];

jest.mock('@/contexts/CategoryContext', () => ({
  useCategoryContext: () => ({
    categories: mockCategories,
    getCategoryLabel: (key: string) => key,
    getCategoryColor: () => '#123456',
    getCategoryBudget: (key: string) => mockCategories.find(item => item.key === key)?.budget ?? null,
  }),
}));

it('[BUD-001] 예산 설정 여부로 묶고 두 그룹의 설정 순서와 목록에 없는 과거 지출을 보존한다', () => {
  const expenses = ['과거', '생활', '고정', '간식', '기타', '교통', '생활'].map((category, index) => ({
    id: String(index), aggregateVersion: 1, date: '2026-12-12', merchant: '가게', category, amount: 6_000,
  }));
  const select = jest.fn();
  render(<CategorySummary expenses={expenses} onCategoryClick={select} />);

  const rows = screen.getAllByRole('button');
  const order = ['교통', '간식', '생활', '기타', '고정', '과거'];
  expect(rows).toHaveLength(order.length);
  order.forEach((label, index) => expect(rows[index]).toHaveTextContent(label));
  expect(rows[2]).toHaveTextContent('12,000원');
  fireEvent.click(rows[2]);
  expect(select).toHaveBeenCalledWith('생활');
});
