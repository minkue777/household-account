import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import IncomeSummaryModal from '@/components/expense/IncomeSummaryModal';
import type { Expense } from '@/types/expense';

jest.mock('@/components/expense/ExpenseEditModal', () => ({ __esModule: true, default: ({ onSave, onDelete }: {
  onSave: (changes: { memo: string }) => Promise<void>; onDelete: () => Promise<void>;
}) => <div><button onClick={() => void onSave({ memo: '작성 중인 초안' })}>초안 저장</button>
  <button onClick={() => void onDelete()}>초안 삭제</button></div> }));

test('월 수입은 같은 날을 한 번만 표시하고 시각이 없는 내역도 항목명을 중복하지 않는다', () => {
  const income: Expense = {
    id: 'old', aggregateVersion: 1, transactionType: 'income', category: 'etc',
    date: '2026-12-19', merchant: '환급금', amount: 2000,
  };
  render(<IncomeSummaryModal
    isOpen mode="monthly" currentYear={2026} currentMonth={12} onClose={jest.fn()}
    expenses={[
      income,
      { ...income, id: 'am', date: '2026-12-20', time: '09:10', merchant: '수입', memo: '급여' },
      { ...income, id: 'pm', date: '2026-12-20', time: '16:40', merchant: '은행', memo: '예금 이자' },
    ]}
  />);
  const dialog = screen.getByRole('dialog', { name: '12월 수입 내역' });
  const dates = dialog.querySelectorAll('time');
  expect(Array.from(dates, day => day.dateTime)).toEqual(['2026-12-20', '2026-12-19']);
  expect(dates[0]).toHaveTextContent('20일요일');
  expect(dates[1]).toHaveTextContent('19토요일');
  expect(within(dialog).queryByText('수입')).not.toBeInTheDocument();
  expect(within(dialog).getByText('16:40 · 은행')).toBeVisible();
  expect(within(dialog).getByText('환급금')).toBeVisible();
  expect(within(dialog).getByRole('button', { name: /2026-12-20.*급여.*09:10/ })).toBeVisible();
});

test('연 수입은 최신 월의 내역을 시각 역순으로 열고 다른 달을 누르면 해당 월만 펼친다', () => {
  const income: Expense = {
    id: 'oct', aggregateVersion: 1, transactionType: 'income', category: 'etc',
    date: '2026-10-05', time: '10:00', merchant: '수입', memo: '급여', amount: 3000,
  };
  render(<IncomeSummaryModal
    isOpen mode="yearly" currentYear={2026} currentMonth={10} onClose={jest.fn()}
    expenses={[
      income,
      { ...income, id: 'sep', date: '2026-09-25', memo: '환급금', amount: 2000 },
      { ...income, id: 'bonus', time: '17:00', memo: '상여금', amount: 1000 },
    ]}
  />);
  const dialog = within(screen.getByRole('dialog', { name: '2026년 수입 내역' }));
  expect(dialog.getByText('3건 · 6,000원')).toBeVisible();
  expect(dialog.getByRole('button', { name: /2026년 10월.*4,000원/, expanded: true })).toBeVisible();
  expect(dialog.getByText('월요일').closest('time')).toHaveAttribute('datetime', '2026-10-05');
  expect(dialog.queryByText('수입')).not.toBeInTheDocument();
  const items = dialog.getAllByRole('button', { name: /급여|상여금/ });
  expect(items[0]).toHaveTextContent('상여금');
  expect(items[1]).toHaveTextContent('급여');
  fireEvent.click(dialog.getByRole('button', { name: /2026년 9월/, expanded: false }));
  expect(dialog.queryByText('상여금')).not.toBeInTheDocument();
  expect(dialog.getByText('금요일').closest('time')).toHaveAttribute('datetime', '2026-09-25');
  expect(dialog.getByRole('button', { name: /환급금/ })).toBeVisible();
});

test('연 수입 갱신은 펼친 월과 키보드 포커스를 보존하고 사라진 월만 최신 월로 바꾼다', () => {
  const income: Expense = { id: 'oct', aggregateVersion: 1, transactionType: 'income', category: 'salary',
    date: '2026-10-05', merchant: '급여', amount: 1000 };
  const prior = { ...income, id: 'sep', date: '2026-09-01', merchant: '보너스' };
  const props = { isOpen: true, mode: 'yearly' as const, currentYear: 2026, currentMonth: 10, onClose: jest.fn() };
  const { rerender } = render(<IncomeSummaryModal {...props} expenses={[income, prior]} />);
  const september = screen.getByRole('button', { name: /2026년 9월/ });
  september.focus();
  fireEvent.click(september);
  rerender(<IncomeSummaryModal {...props} expenses={[income, { ...prior, amount: 3000 }]} />);
  expect(september).toHaveFocus();
  expect(september).toHaveAttribute('aria-expanded', 'true');
  expect(screen.getByRole('button', { name: /보너스/ })).toHaveTextContent('3,000원');
  rerender(<IncomeSummaryModal {...props} expenses={[income]} />);
  const october = screen.getByRole('button', { name: /2026년 10월/ });
  expect(october).toHaveAttribute('aria-expanded', 'true');
  fireEvent.click(october);
  rerender(<IncomeSummaryModal {...props} expenses={[income, prior]} />);
  expect(october).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByRole('button', { expanded: true })).not.toBeInTheDocument();
});

test.each(['save', 'delete'])('[LED-005] 수입 요약 %s는 편집을 시작한 버전을 전달한다', async action => {
  const expense: Expense = { id: 'income', aggregateVersion: 1, transactionType: 'income', category: 'salary',
    date: '2026-10-05', merchant: '급여', amount: 1000 };
  const onExpenseUpdate = jest.fn().mockResolvedValue(undefined);
  const onDelete = jest.fn().mockResolvedValue(undefined);
  const props = { isOpen: true, mode: 'monthly' as const, currentYear: 2026, currentMonth: 10, onClose: jest.fn(), onExpenseUpdate, onDelete };
  const { rerender } = render(<IncomeSummaryModal {...props} expenses={[expense]} />);
  fireEvent.click(screen.getByText('급여'));
  rerender(<IncomeSummaryModal {...props} expenses={[{ ...expense, aggregateVersion: 2, memo: '다른 사람의 수정' }]} />);
  fireEvent.click(screen.getByRole('button', { name: action === 'save' ? '초안 저장' : '초안 삭제' }));
  await waitFor(() => {
    if (action === 'save') expect(onExpenseUpdate).toHaveBeenCalledWith('income', { memo: '작성 중인 초안' }, 1);
    else expect(onDelete).toHaveBeenCalledWith('income', 1);
  });
});
