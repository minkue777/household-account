import { fireEvent, render, screen, within } from '@testing-library/react';
import BalanceCards from '@/components/BalanceCards';
import { useCategoryContext } from '@/contexts/CategoryContext';
import type { Expense } from '@/types/expense';

jest.mock('@/contexts/CategoryContext', () => ({
  useCategoryContext: jest.fn(),
}));

const mockUseCategoryContext = jest.mocked(useCategoryContext);

const expense: Expense = {
  id: 'expense-1',
  aggregateVersion: 1,
  amount: 100,
  merchant: '상점',
  category: 'food',
  date: '2026-07-28',
  transactionType: 'expense',
};

function card(label: string) {
  const element = screen.getByText(label).closest('.balance-card-glass');
  if (element === null) throw new Error(`${label} 카드를 찾을 수 없습니다.`);
  return within(element as HTMLElement);
}

describe('요약 카드의 준비·실패·값 표시 계약', () => {
  test('[T-HOME-001][HOME-003] source failure, observed zero and NoData remain distinct while the other card stays usable', () => {
    const props = { currentYear: 2026, currentMonth: 7, expenses: [], yearlySpent: null, summaryConfig: { leftCard: 'localCurrencyBalance' as const, rightCard: 'monthlySpent' as const }, transactionType: 'expense' as const, localCurrencyBalance: null };
    const { rerender } = render(<BalanceCards {...props} sourceErrors={{ localCurrencyBalance: true }} />);
    expect(card('지역화폐 잔액').getByText('조회 실패')).toBeInTheDocument();
    expect(card('7월 지출').getByText('0')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('일부 카드');
    rerender(<BalanceCards {...props} />);
    expect(card('지역화폐 잔액').getByText('데이터 없음')).toBeInTheDocument();
    rerender(<BalanceCards {...props} localCurrencyBalance={{ balance: 0, currencyType: 'gyeonggi', updatedAt: null }} />);
    expect(card('지역화폐 잔액').getByText('0')).toBeInTheDocument();
  });
  beforeEach(() => {
    mockUseCategoryContext.mockReturnValue({
      activeCategories: [
        {
          id: 'category-food',
          householdId: 'house-1',
          key: 'food',
          label: '식비',
          color: '#000000',
          budget: 200,
          isActive: true,
          isDefault: false,
          order: 1,
        },
      ],
    } as ReturnType<typeof useCategoryContext>);
  });

  test('금액에만 원을 표시하고 상세 조회가 가능한 카드만 버튼으로 연다', () => {
    const onLocalCurrencyClick = jest.fn();
    const props = {
      currentYear: 2026, currentMonth: 7, yearlySpent: null, transactionType: 'expense' as const,
      summaryConfig: { leftCard: 'localCurrencyBalance', rightCard: 'monthlyRemainingBudget' } as const,
      localCurrencyBalance: { balance: 0, currencyType: 'gyeonggi', updatedAt: null },
      expenses: [{ ...expense, amount: 3200 }], onLocalCurrencyClick,
    };
    const { rerender } = render(<BalanceCards {...props} />);
    expect(card('7월 잔여 예산').getByText('-3,000')).toHaveTextContent('-3,000원');
    const balance = screen.getByRole('button');
    expect(balance).toHaveAccessibleName(/지역화폐 잔액/);
    expect(balance).toHaveTextContent('0원');
    fireEvent.click(balance);
    expect(onLocalCurrencyClick).toHaveBeenCalledWith('gyeonggi');
    rerender(<BalanceCards {...props} sourceErrors={{ localCurrencyBalance: true }} />);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(card('지역화폐 잔액').getByText('조회 실패')).toHaveTextContent(/^조회 실패$/);
  });

  test('월 이동 중 수입 상세를 빈 내역으로 열지 않고 확인된 0원은 열 수 있다', () => {
    const onMonthlyIncomeClick = jest.fn();
    const props = {
      currentYear: 2026, currentMonth: 7, yearlySpent: 5000, transactionType: 'income' as const,
      expenses: [], localCurrencyBalance: null, onMonthlyIncomeClick, onYearlyIncomeClick: jest.fn(),
      summaryConfig: { leftCard: 'monthlySpent', rightCard: 'monthlyRemainingBudget' } as const,
    };
    const { rerender } = render(<BalanceCards {...props} ledgerReady={false} />);
    const month = screen.getByRole('button', { name: /7월 수입/ });
    expect(month).toHaveTextContent('-');
    expect(month).toBeDisabled();
    expect(screen.getByRole('button', { name: /2026년 수입/ })).toBeEnabled();
    fireEvent.click(month);
    expect(onMonthlyIncomeClick).not.toHaveBeenCalled();

    rerender(<BalanceCards {...props} ledgerReady />);
    expect(month).toHaveTextContent('0원');
    fireEvent.click(month);
    expect(onMonthlyIncomeClick).toHaveBeenCalledTimes(1);
  });

  test('기존에 같은 카드를 두 장 저장한 가구도 구성을 바꾸면 새 카드 두 장만 보인다', () => {
    const props = {
      currentYear: 2026, currentMonth: 7, yearlySpent: 5000, transactionType: 'expense' as const,
      expenses: [expense], localCurrencyBalance: null,
    };
    const { rerender } = render(
      <BalanceCards {...props} summaryConfig={{ leftCard: 'monthlySpent', rightCard: 'monthlySpent' }} />
    );
    expect(screen.getAllByText('7월 지출')).toHaveLength(2);
    rerender(
      <BalanceCards {...props} summaryConfig={{ leftCard: 'yearlySpent', rightCard: 'monthlyRemainingBudget' }} />
    );
    expect(screen.queryByText('7월 지출')).not.toBeInTheDocument();
    expect(card('2026년 지출').getByText('5,000')).toBeInTheDocument();
    expect(card('7월 잔여 예산').getByText('100')).toBeInTheDocument();
  });

  test('월 원장과 카테고리는 각각 도착한 뒤 자신이 필요한 카드만 확정한다', () => {
    const props = {
      currentYear: 2026,
      currentMonth: 7,
      expenses: [expense],
      yearlySpent: null,
      summaryConfig: {
        leftCard: 'monthlyRemainingBudget' as const,
        rightCard: 'monthlySpent' as const,
      },
      transactionType: 'expense' as const,
      localCurrencyBalance: null,
    };
    const { rerender } = render(
      <BalanceCards {...props} ledgerReady={false} categoriesReady={false} />
    );

    expect(card('7월 잔여 예산').getByText('-')).toBeInTheDocument();
    expect(card('7월 지출').getByText('-')).toBeInTheDocument();

    rerender(
      <BalanceCards {...props} ledgerReady={true} categoriesReady={false} />
    );
    expect(card('7월 잔여 예산').getByText('-')).toBeInTheDocument();
    expect(card('7월 지출').getByText('100')).toBeInTheDocument();

    rerender(
      <BalanceCards {...props} ledgerReady={true} categoriesReady={true} />
    );
    expect(card('7월 잔여 예산').getByText('100')).toBeInTheDocument();
  });

  test('지역화폐가 먼저 도착하면 원장 대기와 무관하게 즉시 표시한다', () => {
    render(
      <BalanceCards
        currentYear={2026}
        currentMonth={7}
        expenses={[]}
        yearlySpent={null}
        summaryConfig={{
          leftCard: 'localCurrencyBalance',
          rightCard: 'monthlySpent',
        }}
        transactionType="expense"
        localCurrencyBalance={{
          currencyType: 'gyeonggi',
          balance: 12_345,
          updatedAt: new Date('2026-07-28T00:00:00.000Z'),
        }}
        ledgerReady={false}
        categoriesReady={false}
      />
    );

    expect(card('지역화폐 잔액').getByText('12,345')).toBeInTheDocument();
    expect(card('7월 지출').getByText('-')).toBeInTheDocument();
  });
});
