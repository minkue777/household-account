import { fireEvent, render, screen, within } from '@testing-library/react';
import Calendar from '@/components/Calendar';
import { groupLedgerByDate } from '@/features/ledger/domain/ledgerDays';
import type { Expense } from '@/types/expense';

jest.mock('@/contexts/CategoryContext', () => ({
  useCategoryContext: () => ({ getCategoryColor: () => '#123456' }),
}));

test('1천원 미만의 합계는 0천으로 줄이지 않는다', () => {
  const rows: Expense[] = [1, 600, 999, 1000].map((amount, index) => ({
    id: String(index), aggregateVersion: 1, date: '2028-02-0' + (index + 1), merchant: '버스', category: 'food', amount,
  }));
  render(<Calendar year={2028} month={2} selectedDate={null} onDateClick={jest.fn()} ledgerDays={groupLedgerByDate(rows)} />);
  ['1원', '600원', '999원', '1천'].forEach((value, index) => {
    expect(within(screen.getByTestId('calendar-day-2028-02-0' + (index + 1))).getByText(value)).toBeInTheDocument();
  });
});

test('윤년 말일의 모든 거래를 합산하고 첫 세 건만 미리 보여주며 날짜가 옮겨진 거래도 갱신한다', () => {
  const rows: Expense[] = [1_000, 2_000, 3_000, 5_500, -500].map((amount, i) => ({
    id: String(i), aggregateVersion: 1, date: '2028-02-29', merchant: `거래 ${i}`, category: 'food', amount,
  }));
  const props = { year: 2028, month: 2, onDateClick: jest.fn(), selectedDate: null };
  const { rerender } = render(<Calendar {...props} ledgerDays={groupLedgerByDate(rows)} />);
  const lastDay = screen.getByTestId('calendar-day-2028-02-29');
  const preview = within(lastDay);
  expect(preview.getByText('11,000')).toBeInTheDocument();
  expect(preview.getByText('1만')).toBeInTheDocument();
  expect(preview.getAllByText(/^거래 /).map(item => item.textContent)).toEqual(['거래 0', '거래 1', '거래 2']);
  expect(preview.getByText('+2건')).toBeInTheDocument();
  fireEvent.click(lastDay);
  expect(props.onDateClick).toHaveBeenCalledWith('2028-02-29');

  const updated = [{ ...rows[0], date: '2028-02-01' }, ...rows.slice(1)];
  rerender(<Calendar {...props} selectedDate="2028-02-29" ledgerDays={groupLedgerByDate(updated)} />);
  expect(preview.getByText('10,000')).toBeInTheDocument();
  expect(preview.queryByText('거래 0')).not.toBeInTheDocument();
  expect(preview.getByText('+1건')).toBeInTheDocument();
  const firstDay = within(screen.getByTestId('calendar-day-2028-02-01'));
  expect(firstDay.getByText('1천')).toBeInTheDocument();
  expect(firstDay.getByText('거래 0')).toBeInTheDocument();
});
