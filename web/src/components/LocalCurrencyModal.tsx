'use client';

import { useLayoutEffect, useRef } from 'react';
import { CreditCard, X } from 'lucide-react';
import ModalOverlay, { ledgerOverlayClass } from '@/components/common/ModalOverlay';
import { compareLedgerTransactions } from '@/features/ledger/domain/ledgerTransactionOrder';
import { Expense } from '@/types/expense';
import ExpenseCategoryBadge from './expense/ExpenseCategoryBadge';

interface LocalCurrencyModalProps {
  currencyType: string;
  expenses: Expense[];
  currentMonth: number;
  onClose: () => void;
  onExpenseClick: (expense: Expense) => void;
}

export default function LocalCurrencyModal({
  currencyType,
  expenses: monthlyExpenses,
  currentMonth,
  onClose,
  onExpenseClick,
}: LocalCurrencyModalProps) {
  const closeRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    closeRef.current?.focus({ preventScroll: true });
  }, []);

  const expenses = currencyType === 'legacy-unknown' ? [] : monthlyExpenses
    .filter(expense => expense.localCurrencyType === currencyType)
    .sort(compareLedgerTransactions);
  const total = expenses.reduce((sum, expense) => sum + expense.amount, 0);
  return (
    <ModalOverlay className={ledgerOverlayClass} onClose={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="지역화폐 지출내역"
        className="my-auto flex max-h-[80dvh] w-full max-w-lg flex-col overflow-hidden rounded-2xl bg-white shadow-xl"
        onKeyDown={event => { if (event.key === 'Escape') onClose(); }}
      >
        <div className="winter-dialog-header flex shrink-0 items-center gap-3 px-4 py-3">
          <CreditCard aria-hidden className="h-6 w-6 shrink-0 text-amber-100" />
          <div className="flex-1">
            <h3 className="text-lg font-semibold">지역화폐 지출내역</h3>
            <p className="text-sm tabular-nums text-emerald-50">
              {currentMonth}월 · {expenses.length}건 · {total.toLocaleString()}원
            </p>
          </div>
          <button type="button" ref={closeRef} onClick={onClose} className="winter-dialog-icon shrink-0 rounded-lg" aria-label="닫기">
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="divide-y divide-slate-100 overflow-y-auto overscroll-contain px-4">
          {expenses.length === 0 && (
            <p className="py-10 text-center text-sm text-slate-500">이번 달 지역화폐 지출 내역이 없습니다.</p>
          )}
          {expenses.map(expense => (
            <button
              type="button"
              key={expense.id}
              className="flex w-full items-center gap-3 py-3.5 text-left [@media(hover:hover)]:hover:bg-slate-50"
              onClick={() => onExpenseClick(expense)}
            >
              <ExpenseCategoryBadge category={expense.category} />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium text-slate-800">{expense.merchant}</span>
                <span className="block truncate text-[13px] text-slate-500">
                  {expense.date}{expense.memo && ` · ${expense.memo}`}
                </span>
              </span>
              <span className="shrink-0 font-semibold tabular-nums text-slate-800">
                {expense.amount.toLocaleString()}원
              </span>
            </button>
          ))}
        </div>
      </div>
    </ModalOverlay>
  );
}
