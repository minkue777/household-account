'use client';

import { useEffect, useMemo, useState } from 'react';
import { X } from 'lucide-react';
import ModalOverlay from '@/components/common/ModalOverlay';
import { Expense } from '@/types/expense';
import MonthlyTransactionList, { groupMonthlyTransactions, TransactionRows } from '../MonthlyTransactionList';
import ExpenseEditModal from './ExpenseEditModal';
import { useExpenseEditor } from './hooks/useExpenseEditor';

type IncomeSummaryMode = 'monthly' | 'yearly';

interface IncomeSummaryModalProps {
  isOpen: boolean;
  mode: IncomeSummaryMode;
  expenses: Expense[];
  currentYear: number;
  currentMonth: number;
  onClose: () => void;
  onExpenseUpdate?: (
    expenseId: string,
    data: { amount?: number; memo?: string; category?: string; merchant?: string; date?: string },
    expectedVersion: number,
  ) => Promise<void> | void;
  onDelete?: (expenseId: string, expectedVersion: number) => Promise<void> | void;
}

export default function IncomeSummaryModal(props: IncomeSummaryModalProps) {
  if (!props.isOpen) return null;
  const period = props.mode === 'monthly' ? `${props.currentYear}-${props.currentMonth}` : props.currentYear;
  return <OpenIncomeSummary key={period} {...props} />;
}

function OpenIncomeSummary({
  mode,
  expenses,
  currentYear,
  currentMonth,
  onClose,
  onExpenseUpdate,
  onDelete,
}: IncomeSummaryModalProps) {
  const { expense: selectedExpense, selectExpense: setSelectedExpense, editorKey } = useExpenseEditor();
  const { months, total } = useMemo(() => groupMonthlyTransactions(expenses), [expenses]);
  const [expandedMonth, setExpandedMonth] = useState<string | null | undefined>(months[0]?.month);

  const title = mode === 'monthly' ? `${currentMonth}월 수입 내역` : `${currentYear}년 수입 내역`;

  useEffect(() => {
    // null은 사용자가 직접 접은 상태입니다. 비어 있던 목록이 채워지거나 선택한 월이 사라질 때만 보정합니다.
    if (mode === 'yearly' && expandedMonth !== null && !months.some(group => group.month === expandedMonth)) {
      setExpandedMonth(months[0]?.month);
    }
  }, [months, mode, expandedMonth]);

  const handleSaveEdit = async (updates: {
    amount?: number;
    memo?: string;
    category?: string;
    merchant?: string;
    date?: string;
  }) => {
    if (!selectedExpense || !onExpenseUpdate) {
      return;
    }

    await onExpenseUpdate(selectedExpense.id, updates, selectedExpense.aggregateVersion);
  };

  const handleDeleteExpense = async () => {
    if (!selectedExpense || !onDelete) {
      return;
    }

    await onDelete(selectedExpense.id, selectedExpense.aggregateVersion);
  };

  return (
    <>
      <ModalOverlay
        className="fixed inset-0 z-[9999] flex items-center justify-center bg-slate-900/30 p-4 backdrop-blur-sm"
        onClose={onClose}
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-label={title}
          className="flex max-h-[85dvh] w-full max-w-lg flex-col overflow-hidden rounded-2xl bg-white shadow-xl"
        >
          <div className="winter-dialog-header flex shrink-0 items-center gap-3 py-3 pl-5 pr-3">
            <div className="min-w-0">
              <h3 className="text-lg font-semibold">{title}</h3>
              <p className="mt-0.5 text-sm tabular-nums text-emerald-50 [overflow-wrap:anywhere]">
                {expenses.length}건 · {total.toLocaleString()}원
              </p>
            </div>
            <span aria-hidden className="winter-dialog-ornaments" />
            <button
              type="button"
              onClick={onClose}
              className="winter-dialog-icon shrink-0 rounded-lg"
              aria-label="닫기"
            >
              <X aria-hidden className="size-5" />
            </button>
          </div>
          <div className="overflow-y-auto px-3 py-1.5">
            {expenses.length === 0 ? (
              <div className="py-12 text-center text-sm text-slate-500">등록된 수입이 없습니다.</div>
            ) : mode === 'monthly' ? (
              <TransactionRows expenses={expenses} searchType="income" groupByDay onExpenseClick={setSelectedExpense} />
            ) : (
              <MonthlyTransactionList
                months={months}
                expandedMonth={expandedMonth ?? null}
                onExpandedMonthChange={setExpandedMonth}
                onExpenseClick={setSelectedExpense}
                searchType="income"
                groupByDay
              />
            )}
          </div>
        </div>
      </ModalOverlay>

      {selectedExpense && (
        <ExpenseEditModal
          key={editorKey}
          expense={selectedExpense}
          isOpen={!!selectedExpense}
          onClose={() => setSelectedExpense(null)}
          onSave={handleSaveEdit}
          onDelete={onDelete ? handleDeleteExpense : undefined}
          transactionType="income"
        />
      )}
    </>
  );
}
