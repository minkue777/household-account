import { fireEvent, render, screen, within } from '@testing-library/react';
import type { Expense } from '@/types/expense';
import LedgerPage from '@/components/home/LedgerPage';

const mockCalendar = jest.fn();
const mockCategories = ['식비', '생활'].map(key => ({ key, label: key, color: '#076554', budget: 20000, isActive: true }));
const food: Expense = {
  id: 'meal', aggregateVersion: 1, date: '2026-12-01', merchant: '식당', category: '식비',
  amount: 3000, localCurrencyType: 'gyeonggi',
};
let mockExpenses: Expense[];
let mockHousehold: string;
let mockCurrency: string;

jest.mock('@/contexts/HouseholdContext', () => ({
  useHousehold: () => ({ householdKey: mockHousehold, isSessionVerified: true }),
}));
jest.mock('@/contexts/CategoryContext', () => ({
  useCategoryContext: () => ({
    categories: mockCategories, activeCategories: mockCategories, serverSnapshotReady: true,
    getCategoryBudget: () => 20000, getCategoryLabel: (key: string) => key, getCategoryColor: () => '#076554',
  }),
}));
jest.mock('@/contexts/LedgerReadModelContext', () => ({
  useLedgerReadModel: () => ({
    expenses: mockExpenses, serverSnapshotReady: true, setDisplayedHousehold: jest.fn(),
    localCurrencyBalance: { currencyType: mockCurrency, balance: 5000 }, localCurrencyReady: true,
    yearSummary: { expenses: [], total: null },
  }),
}));
jest.mock('@/features/home-preferences/homePreferences', () => ({
  useHomePreferences: () => ({ configuration: { leftCard: 'localCurrencyBalance', rightCard: 'monthlySpent' }, ready: true }),
}));
jest.mock('@/features/ledger/useLedgerHomeReadiness', () => ({ useLedgerHomeReadiness: jest.fn() }));
jest.mock('@/features/ledger/useLedgerEditLink', () => ({ useLedgerEditLink: jest.fn() }));
jest.mock('@/components/Calendar', () => ({ __esModule: true, default: () => { mockCalendar(); return null; } }));
jest.mock('@/components/HomeHeader', () => ({ __esModule: true, default: () => null }));
jest.mock('@/components/search/SearchModal', () => ({ __esModule: true, default: () => null }));
jest.mock('@/components/expense/ExpenseDetail', () => ({
  __esModule: true,
  default: ({ date, autoEditExpenseId }: { date: string; autoEditExpenseId: string }) => <p>{date} {autoEditExpenseId}</p>,
}));

beforeEach(() => {
  mockExpenses = [food, { ...food, id: 'shop', merchant: '상점', category: '생활', amount: 2000 },
    { ...food, id: 'cafe', merchant: '카페', date: '2026-12-02', localCurrencyType: 'daejeon' }];
  mockHousehold = 'home';
  mockCurrency = 'gyeonggi';
});

test('포인터 준비나 비동기 대기 없이 첫 클릭에 바로 열고 열기·닫기·카테고리 전환도 달력을 다시 그리지 않는다', async () => {
  render(<LedgerPage transactionType="expense" />);
  const currency = screen.getByRole('button', { name: /지역화폐 잔액/ });
  const foodCategory = screen.getByRole('button', { name: /식비/ });
  const calendarRenders = mockCalendar.mock.calls.length;
  expect(calendarRenders).toBeGreaterThan(0);
  fireEvent.pointerDown(currency, { pointerType: 'touch' });
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(currency);
  expect(screen.queryByRole('status')).toBeNull();
  const local = screen.getByRole('dialog', { name: '지역화폐 지출내역' });
  expect(local).toHaveTextContent('2건 · 5,000원');
  expect(local).not.toHaveTextContent('카페');
  fireEvent.keyDown(local, { key: 'Escape' });
  foodCategory.focus();
  expect(foodCategory).toHaveFocus();
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(foodCategory);
  expect(screen.queryByRole('status')).toBeNull();
  const dialog = screen.getByRole('dialog', { name: '식비' });
  expect(dialog).toHaveTextContent('2건');
  expect(dialog).toHaveTextContent('6,000원 / 20,000원 (30%)');
  expect(dialog).not.toHaveTextContent('상점');
  expect(within(dialog).getAllByRole('button').slice(1).map(b => b.textContent)).toEqual([
    expect.stringContaining('카페'), expect.stringContaining('식당'),
  ]);
  fireEvent.click(within(dialog).getByRole('button', { name: '닫기' }));
  fireEvent.click(screen.getByRole('button', { name: /생활/ }));
  expect(screen.getByRole('dialog', { name: '생활' })).toHaveTextContent('상점');
  expect(mockCalendar).toHaveBeenCalledTimes(calendarRenders);
  fireEvent.click(screen.getByText('상점'));
  expect(await screen.findByText('2026-12-01 shop')).toBeVisible();
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('선택한 카테고리는 최신 원장을 따르고 가구가 바뀌면 닫힌다', () => {
  const view = render(<LedgerPage transactionType="expense" />);
  fireEvent.click(screen.getByRole('button', { name: /식비/ }));
  const dialog = screen.getByRole('dialog', { name: '식비' });
  mockExpenses = [{ ...food, amount: 4000, merchant: '변경된 거래' }];
  view.rerender(<LedgerPage transactionType="expense" />);
  expect(dialog).toHaveTextContent('변경된 거래');
  expect(dialog).toHaveTextContent('4,000원 / 20,000원 (20%)');
  expect(dialog).not.toHaveTextContent('카페');
  mockHousehold = 'next';
  view.rerender(<LedgerPage transactionType="expense" />);
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('구형 지역화폐는 문자열이 같아도 미확인 거래를 포함하지 않는다', () => {
  mockCurrency = 'legacy-unknown';
  mockExpenses = [{ ...food, localCurrencyType: mockCurrency }];
  render(<LedgerPage transactionType="expense" />);
  fireEvent.click(screen.getByRole('button', { name: /지역화폐 잔액/ }));
  const dialog = screen.getByRole('dialog', { name: '지역화폐 지출내역' });
  expect(dialog).toHaveTextContent('이번 달 지역화폐 지출 내역이 없습니다.');
  expect(dialog).not.toHaveTextContent('식당');
});
