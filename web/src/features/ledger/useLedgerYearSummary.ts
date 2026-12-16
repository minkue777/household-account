'use client';

import { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import type { Expense, TransactionType } from '@/types/expense';

const EMPTY_EXPENSES: Expense[] = [];

/** 연간 요약의 구독·실패·범위 폐기를 소유하며, 월 원장 수신 뒤에 시작합니다. */
export function useLedgerYearSummary({ year, transactionType, householdKey, enabled, ready, retainWhileLoading = false, readRefreshKey }: {
  year: number;
  transactionType: TransactionType;
  householdKey: string | null;
  enabled: boolean;
  ready: boolean;
  retainWhileLoading?: boolean;
  readRefreshKey: string;
}) {
  const [expenses, setExpenses] = useState<Expense[] | null>(null);
  const [error, setError] = useState(false);
  // 같은 해의 월 이동은 기존 연간 구독을 끊지 않습니다. 새 범위는 월 원장을 기다립니다.
  const [listeningTo, setListeningTo] = useState<string | null>(null);
  const range = JSON.stringify([householdKey, year, transactionType, readRefreshKey]);
  const active = ready || (retainWhileLoading && !error && listeningTo === range);

  useLayoutEffect(() => {
    setExpenses(null);
    setError(false);
  }, [year, transactionType, householdKey, enabled]);

  useEffect(() => {
    if (!enabled || !active || !householdKey) {
      setListeningTo(null);
      return;
    }
    setListeningTo(range);
    let cancelled = false;
    let unsubscribe: (() => void) | undefined;
    void import('@/lib/expenseService').then(({ subscribeToDateRangeExpenses }) => {
      if (cancelled) return;
      unsubscribe = subscribeToDateRangeExpenses(`${year}-01-01`, `${year}-12-31`, items => {
        if (cancelled) return;
        setExpenses(items);
        setError(false);
      }, {
        transactionType,
        serverFirst: true,
        // 같은 범위의 마지막 성공값은 남기고 실패를 유효한 0원으로 바꾸지 않습니다.
        onError: () => { if (!cancelled) setError(true); },
      });
    }).catch(() => { if (!cancelled) setError(true); });
    return () => { cancelled = true; unsubscribe?.(); };
  }, [enabled, active, householdKey, year, transactionType, range]);

  const total = useMemo(() => expenses?.reduce((sum, expense) => sum + expense.amount, 0) ?? null, [expenses]);
  return useMemo(() => ({ expenses: expenses ?? EMPTY_EXPENSES, total, error }), [expenses, total, error]);
}
