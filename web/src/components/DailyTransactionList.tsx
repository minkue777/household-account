import { ChevronRight } from 'lucide-react';
import { groupLedgerByDate } from '@/features/ledger/domain/ledgerDays';
import { getLedgerPrimaryText, getLedgerSecondaryText } from '@/lib/utils/ledgerDisplay';
import type { Expense, TransactionType } from '@/types/expense';

interface DailyTransactionListProps {
  expenses: Expense[];
  transactionType: TransactionType;
  onExpenseClick: (expense: Expense) => void;
}

export default function DailyTransactionList({ expenses, transactionType, onExpenseClick }: DailyTransactionListProps) {
  const days = groupLedgerByDate(expenses);
  return (
    <div className="divide-y divide-[#e6edf1]">
      {Array.from(days).sort(([a], [b]) => b.localeCompare(a)).map(([date, { expenses: entries }]) => {
        const day = new Date(date);
        const weekday = day.getUTCDay();
        const dayColor = weekday === 0 ? 'bg-rose-50 text-rose-700'
          : weekday === 6 ? 'bg-blue-50 text-blue-700' : 'bg-[#f0f5f4] text-[#305c52]';

        return (
          <div key={date} className="flex items-start gap-3 py-1">
            <time dateTime={date} className={`mt-2 w-10 shrink-0 rounded-[10px] py-1 text-center ${dayColor}`}>
              <span className="block text-[17px] font-bold leading-5 tabular-nums">{day.getUTCDate()}</span>
              <span className="block text-[11px] font-medium leading-4">{'일월화수목금토'[weekday]}요일</span>
            </time>
            <div className="min-w-0 flex-1 divide-y divide-slate-100">
              {entries.map(expense => {
                const title = getLedgerPrimaryText(expense, transactionType);
                const secondary = getLedgerSecondaryText(expense, transactionType);
                const detail = [expense.time, transactionType === 'income' && secondary === title ? undefined : secondary].filter(Boolean).join(' · ');
                return (
                  <button
                    key={expense.id}
                    type="button"
                    onClick={() => onExpenseClick(expense)}
                    className="flex min-h-[60px] w-full items-center gap-2 py-2.5 text-left active:bg-slate-100 [@media(hover:hover)]:hover:bg-slate-50"
                  >
                    <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                      <span className="sr-only">{date} </span>
                      <span className="block break-keep text-[15px] font-[560] leading-5 tracking-tight text-slate-800">{title}</span>
                      {detail && (
                        <span className="mt-0.5 block text-xs leading-[17px] text-slate-500">
                          {detail}
                        </span>
                      )}
                    </span>
                    <span className="max-w-[55%] shrink-0 text-right text-[15px] font-[660] tabular-nums tracking-tight text-[#192635] [overflow-wrap:anywhere]">
                      {expense.amount.toLocaleString()}원
                    </span>
                    <ChevronRight aria-hidden className="-ml-1 h-3.5 w-3.5 shrink-0 text-slate-400" />
                  </button>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}
