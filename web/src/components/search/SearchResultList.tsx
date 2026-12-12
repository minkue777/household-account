'use client';

import { memo, useMemo } from 'react';
import { SearchX } from 'lucide-react';
import type { Expense, TransactionType } from '@/types/expense';
import MonthlyTransactionList, { groupMonthlyTransactions } from '../MonthlyTransactionList';

interface SearchResultListProps {
  keyword: string;
  results: Expense[];
  isSearching: boolean;
  expandedMonth: string | null;
  onExpandedMonthChange: (month: string | null) => void;
  onExpenseClick: (expense: Expense) => void;
  transactionType: TransactionType;
}

export default memo(function SearchResultList({
  keyword,
  results,
  isSearching,
  expandedMonth,
  onExpandedMonthChange,
  onExpenseClick,
  transactionType,
}: SearchResultListProps) {
  const { months, count, total } = useMemo(() => groupMonthlyTransactions(results), [results]);

  if (isSearching && results.length === 0) {
    return (
      <div className="flex justify-center py-10" role="status" aria-label="검색 중">
        <div className="h-6 w-6 animate-spin rounded-full border-2 border-emerald-100 border-t-[#126047]" />
      </div>
    );
  }

  if (results.length === 0) {
    return (
      <div className="break-all px-3 py-10 text-center text-sm text-slate-500">
        <SearchX aria-hidden className="mx-auto mb-3 h-8 w-8 text-slate-400" />
        <p>&quot;{keyword}&quot;에 대한 검색 결과가 없습니다.</p>
      </div>
    );
  }

  return (
    <>
      <div className="sticky top-0 z-10 flex items-baseline justify-between gap-2 border-b border-[#e6edf1] bg-white px-1.5 pb-3 pt-4" role="status">
        <span className="truncate text-sm text-slate-600">&quot;{keyword}&quot; 검색 결과</span>
        <span className="max-w-full shrink-0 text-right text-[15px] font-semibold tabular-nums tracking-tight text-[#126047] [overflow-wrap:anywhere]">
          {count}건 · {total.toLocaleString()}원
        </span>
      </div>
      <MonthlyTransactionList
        months={months}
        expandedMonth={expandedMonth}
        onExpandedMonthChange={onExpandedMonthChange}
        onExpenseClick={onExpenseClick}
        searchType={transactionType}
      />
    </>
  );
});
