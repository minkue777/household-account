'use client';

import { memo, useMemo } from 'react';
import { Calendar, CalendarDays, ChevronRight, CreditCard, Wallet, type LucideIcon } from 'lucide-react';
import { useCategoryContext } from '@/contexts/CategoryContext';
import { Expense, TransactionType } from '@/types/expense';
import { HomeSummaryCardKey, HomeSummaryConfig } from '@/types/household';
import { calculateMonthlyBudgetSummary } from '@/features/category-budget/monthlyBudget';

interface BalanceCardsProps {
  currentYear: number;
  currentMonth: number;
  expenses: Expense[];
  yearlySpent: number | null;
  summaryConfig: HomeSummaryConfig;
  androidBalance?: number;
  transactionType: TransactionType;
  ledgerReady?: boolean;
  categoriesReady?: boolean;
  sourceErrors?: Partial<Record<SummaryCardContent['key'], boolean>>;
  className?: string;
  onMonthlyIncomeClick?: (expenses: Expense[]) => void;
  onYearlyIncomeClick?: () => void;
}

interface SummaryCardContent {
  key: HomeSummaryCardKey | 'monthlyIncome' | 'yearlyIncome' | 'androidBalance';
  label: string;
  value: number | '-';
  icon: LucideIcon;
  onClick?: () => void;
}

export default memo(function BalanceCards({
  currentYear,
  currentMonth,
  expenses,
  yearlySpent,
  summaryConfig,
  androidBalance,
  transactionType,
  ledgerReady = true,
  categoriesReady = true,
  sourceErrors = {},
  className = '',
  onMonthlyIncomeClick,
  onYearlyIncomeClick,
}: BalanceCardsProps) {
  const isIncome = transactionType === 'income';
  const { activeCategories } = useCategoryContext();

  const { remaining, monthlySpent } = useMemo(
    () => calculateMonthlyBudgetSummary(activeCategories, expenses),
    [activeCategories, expenses]
  );

  const monthlyTotal = ledgerReady ? monthlySpent : '-';
  const expenseCard = (key: HomeSummaryCardKey): SummaryCardContent => {
    switch (key) {
      case 'monthlyRemainingBudget':
        return {
          key, label: `${currentMonth}월 잔여 예산`, icon: Wallet,
          value: ledgerReady && categoriesReady ? remaining : '-',
        };
      case 'monthlySpent':
        return { key, label: `${currentMonth}월 지출`, icon: Calendar, value: monthlyTotal };
      case 'yearlySpent':
        return { key, label: `${currentYear}년 지출`, icon: CalendarDays, value: yearlySpent ?? '-' };
    }
  };

  const cards: SummaryCardContent[] = isIncome
    ? [
        {
          key: 'monthlyIncome', label: `${currentMonth}월 수입`, icon: Calendar, value: monthlyTotal,
          onClick: onMonthlyIncomeClick && (() => onMonthlyIncomeClick(expenses)),
        },
        {
          key: 'yearlyIncome', label: `${currentYear}년 수입`, icon: CalendarDays, value: yearlySpent ?? '-',
          onClick: onYearlyIncomeClick,
        },
      ]
    : [
        androidBalance === undefined
          ? expenseCard(summaryConfig.leftCard)
          : { key: 'androidBalance', label: '지역화폐 잔액', icon: CreditCard, value: androidBalance },
        expenseCard(summaryConfig.rightCard),
      ];

  return (
    <div className={`grid grid-cols-2 gap-2.5 ${className}`}>
      {cards.some(card => sourceErrors[card.key]) && <p role="status" className="col-span-2 text-xs text-red-600">일부 카드 정보를 불러오지 못했습니다.</p>}
      {cards.map(({ key, label, icon: Icon, value, onClick }, index) => {
        const open = sourceErrors[key] ? undefined : onClick;
        const Card = open ? 'button' : 'div';
        const display = sourceErrors[key] ? '조회 실패' : value;
        const pending = display === '-';
        const amount = typeof display === 'number' ? display.toLocaleString('ko-KR') : null;

        return (
          <Card
            key={`${index}:${key}`}
            className="balance-card-glass"
            data-illustrated={amount !== null || pending}
            disabled={open ? pending : undefined}
            onClick={open}
            type={open ? 'button' : undefined}
          >
            <span className="balance-label">
              <Icon size={16} aria-hidden="true" />
              <span>{label}</span>
              {open && <ChevronRight size={14} aria-hidden="true" />}
            </span>
            {amount !== null ? (
              <span
                className={typeof value === 'number' && value < 0 ? 'balance-amount text-red-700' : 'balance-amount'}
                data-long={amount.length > 10}
              >
                {amount}<span>원</span>
              </span>
            ) : (
              <span className="balance-status">{display}</span>
            )}
          </Card>
        );
      })}
    </div>
  );
});
