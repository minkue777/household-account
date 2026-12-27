import { useMemo } from 'react';
import { ChevronRight } from 'lucide-react';
import type { Category, Expense, TransactionType } from '@/types/expense';
import ExpenseCategoryBadge, { IncomeBadge } from './expense/ExpenseCategoryBadge';
import { getLedgerPrimaryText, getLedgerSecondaryText } from '@/lib/utils/ledgerDisplay';
import { orderLedgerTransactions } from '@/features/ledger/domain/ledgerTransactionOrder';
import ExpenseTags from './expense/ExpenseTags';
import DailyTransactionList from './DailyTransactionList';

type Month = { month: string; expenses: Expense[]; total: number };

export function groupMonthlyTransactions(expenses: Expense[], category?: Category) {
  const groups = new Map<string, Month>();
  let count = 0;
  let total = 0;
  for (const expense of expenses) {
    if (category !== undefined && expense.category !== category) continue;
    const month = expense.date.slice(0, 7);
    let group = groups.get(month);
    if (!group) {
      group = { month, expenses: [], total: 0 };
      groups.set(month, group);
    }
    group.expenses.push(expense);
    group.total += expense.amount;
    count++;
    total += expense.amount;
  }
  const months = Array.from(groups.values()).sort((left, right) => right.month.localeCompare(left.month));
  return { months, count, total };
}

interface MonthlyTransactionListProps {
  months: Month[];
  expandedMonth: string | null;
  onExpandedMonthChange: (month: string | null) => void;
  onExpenseClick: (expense: Expense) => void;
  searchType?: TransactionType;
  groupByDay?: boolean;
  detailsPending?: boolean;
}

export default function MonthlyTransactionList({
  months, expandedMonth, onExpandedMonthChange, onExpenseClick, searchType, groupByDay, detailsPending,
}: MonthlyTransactionListProps) {
  const visibleExpenses = useMemo(() => {
    const group = months.find(group => group.month === expandedMonth);
    if (!group) return [];
    // 검색과 수입은 원장 순서로 표시하고, 통계는 날짜 순서만 맞춥니다.
    return searchType ? group.expenses : group.expenses.slice().sort((left, right) => right.date.localeCompare(left.date));
  }, [months, expandedMonth, searchType]);

  return (
    <div className="divide-y divide-[#e6edf1]">
      {months.map(group => {
        const { month } = group;
        const [year, monthNumber] = month.split('-');
        const expanded = expandedMonth === month;
        return (
          <div key={month} className="py-1">
            <button
              type="button"
              aria-expanded={expanded}
              // 터치 기기도 :hover가 남을 수 있어 마우스가 진입한 뒤 클릭하기 전까지만 강조합니다.
              onPointerEnter={event => event.currentTarget.toggleAttribute('data-mouse', event.pointerType === 'mouse')}
              onClick={event => {
                event.currentTarget.removeAttribute('data-mouse');
                onExpandedMonthChange(expanded ? null : month);
              }}
              className={`flex min-h-12 w-full flex-wrap items-center gap-x-1.5 rounded-lg px-1.5 py-2 text-left text-sm transition-colors ${
                expanded ? 'bg-emerald-50' : 'data-[mouse]:hover:bg-slate-100'
              }`}
            >
              <ChevronRight aria-hidden="true" className={`h-4 w-4 shrink-0 text-slate-400 transition-transform ${expanded ? 'rotate-90' : ''}`} />
              <span className="font-medium text-slate-800">{year}년 {Number(monthNumber)}월</span>
              <span className="text-xs text-slate-500">{group.expenses.length}건</span>
              <span className="ml-auto text-[15px] font-semibold tabular-nums tracking-tight text-[#192635] [overflow-wrap:anywhere]">{group.total.toLocaleString()}원</span>
            </button>
            {expanded && (detailsPending ? (
              <p role="status" className="py-3 text-center text-sm text-slate-500">상세 내역을 불러오는 중입니다.</p>
            ) : (
              <TransactionRows expenses={visibleExpenses} searchType={searchType} groupByDay={groupByDay} onExpenseClick={onExpenseClick} />
            ))}
          </div>
        );
      })}
    </div>
  );
}

export function TransactionRows({
  expenses, searchType, groupByDay, onExpenseClick,
}: Pick<MonthlyTransactionListProps, 'searchType' | 'groupByDay' | 'onExpenseClick'> & { expenses: Expense[] }) {
  const type = searchType ?? 'expense';
  const rows = useMemo(() => type === 'income' ? orderLedgerTransactions(expenses) : expenses, [expenses, type]);
  if (groupByDay) {
    return <DailyTransactionList expenses={rows} transactionType={type} onExpenseClick={onExpenseClick} />;
  }
  return (
    <div className="divide-y divide-slate-100">
      {rows.map(expense => {
        const secondary = getLedgerSecondaryText(expense, type);
        return (
          <button
            type="button"
            key={expense.id}
            onClick={() => onExpenseClick(expense)}
            className="flex w-full items-center gap-2.5 px-2 py-3 text-left text-sm transition-colors [@media(hover:hover)]:hover:bg-slate-50"
          >
            {searchType === 'expense' && <ExpenseCategoryBadge category={expense.category} />}
            {searchType === 'income' && <IncomeBadge />}
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium text-slate-800">{getLedgerPrimaryText(expense, type)}</span>
              <span className="mt-0.5 flex flex-wrap gap-x-1 break-keep text-xs text-slate-500 [overflow-wrap:anywhere]">
                <span>{expense.date}{secondary && ` · ${secondary}`}</span>
                {searchType === 'expense' && <ExpenseTags tags={expense.tags} />}
              </span>
            </span>
            <span className="max-w-[55%] shrink-0 text-right font-semibold tabular-nums text-slate-800 [overflow-wrap:anywhere]">{expense.amount.toLocaleString()}원</span>
          </button>
        );
      })}
    </div>
  );
}
