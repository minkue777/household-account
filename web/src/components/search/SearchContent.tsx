'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Expense, TransactionType } from '@/types/expense';
import type { SplitItem } from '@/lib/expenseService';
import {
  runSplitMonthsAction,
  runCancelSplitGroupAction,
  runRestoreItemSplitAction,
  runUpdateSplitGroupAction,
} from '@/lib/utils/monthlySplitActions';
import { ExpenseEditModal, ExpenseSplitModal } from '../expense';
import { useExpenseEditor } from '../expense/hooks/useExpenseEditor';
import SearchResultList from './SearchResultList';
import { useAppDialog } from '@/contexts/AppDialogContext';
import { useHousehold } from '@/contexts/HouseholdContext';
import type { LedgerReadTiming } from '@/platform/performance/ledgerReadTiming';

export interface SearchContentProps {
  timing?: LedgerReadTiming;
  keyword: string;
  availableTags?: string[];
  onExpenseUpdate?: (
    expenseId: string,
    data: { amount?: number; memo?: string; category?: string; merchant?: string; date?: string; tags?: string[] },
    expectedVersion?: number
  ) => Promise<void> | void;
  onDelete?: (expenseId: string, expectedVersion?: number) => Promise<void> | void;
  onSplitExpense?: (
    expense: Expense,
    splits: SplitItem[]
  ) => Promise<void> | void;
  transactionType: TransactionType;
}

type ExpenseProjectionSubscription = ReturnType<
  (typeof import('@/lib/expenseService'))['subscribeToExpenseProjection']
>;

interface ExpenseSearchSession {
  sourceWindow: string;
  refresh?: () => Promise<void>;
}

export default function SearchContent({
  timing,
  keyword,
  availableTags = [],
  onExpenseUpdate,
  onDelete,
  onSplitExpense,
  transactionType,
}: SearchContentProps) {
  const { showAlert } = useAppDialog();
  const { householdKey, remoteReadEpoch } = useHousehold();
  const queryKey = JSON.stringify([householdKey, remoteReadEpoch, transactionType, keyword]);
  const [resultKey, setResultKey] = useState(queryKey);
  const queryChanged = resultKey !== queryKey;
  const [results, setResults] = useState<Expense[]>([]);
  const [isSearching, setIsSearching] = useState(Boolean(keyword.trim()));
  const [searchError, setSearchError] = useState('');
  const searchSessionRef = useRef<ExpenseSearchSession | null>(null);
  const { expense: selectedExpense, selectExpense: setSelectedExpense, editorKey } = useExpenseEditor();
  const [splitExpense, setSplitExpense] = useState<Expense | null>(null);
  const [expandedMonth, setExpandedMonth] = useState<string | null>(null);
  const resultsContainerRef = useRef<HTMLDivElement>(null);
  const refreshScrollTopRef = useRef<number | null>(null);
  const projectionRef = useRef<ExpenseProjectionSubscription | null>(null);
  const searchRequestIdRef = useRef(0);

  useLayoutEffect(() => {
    if (refreshScrollTopRef.current !== null && resultsContainerRef.current) {
      resultsContainerRef.current.scrollTop = refreshScrollTopRef.current;
      refreshScrollTopRef.current = null;
    }
  }, [results]);

  useEffect(() => {
    const session: ExpenseSearchSession = { sourceWindow: `search-${Date.now()}-${Math.random()}` };
    searchSessionRef.current = session;
    timing?.begin();
    void import('@/lib/expenseService').then(async service => {
      if (searchSessionRef.current !== session) return;
      try {
        await service.prepareExpenseSearchWindow(session.sourceWindow, transactionType, timing);
      } finally {
        if (searchSessionRef.current === session) timing?.resolved();
      }
    }).catch(() => { /* The actual search reports a preparation failure. */ });
    return () => {
      timing?.cancel();
      if (searchSessionRef.current === session) searchSessionRef.current = null;
      const closingWindowId = session.sourceWindow;
      void import('@/lib/expenseService').then(service => service.closeExpenseSearchWindow?.(closingWindowId))
        .catch(() => { /* 모듈이 열리지 않았다면 해제할 검색 원본도 없습니다. */ });
    };
  }, [householdKey, remoteReadEpoch, transactionType, timing]);

  useLayoutEffect(() => {
    if (keyword.trim() && !queryChanged && !isSearching) return timing?.afterPaint(!!searchError);
  }, [keyword, queryChanged, isSearching, searchError, timing]);

  useEffect(() => {
    setSelectedExpense(null);
    setSplitExpense(null);
  }, [householdKey, remoteReadEpoch, transactionType, setSelectedExpense]);

  const refreshSearch = async (session: ExpenseSearchSession | null) => {
    if (!session || searchSessionRef.current !== session) return;
    const { closeExpenseSearchWindow } = await import('@/lib/expenseService');
    if (searchSessionRef.current !== session) return;
    // A completed mutation invalidates the source even if the user changed or cleared the query.
    closeExpenseSearchWindow(session.sourceWindow);
    session.sourceWindow = `search-${Date.now()}-${Math.random()}`;
    await session.refresh?.();
  };

  const handleSaveEdit = async (updates: {
    amount?: number;
    memo?: string;
    category?: string;
    merchant?: string;
    date?: string;
    tags?: string[];
  }) => {
    if (!selectedExpense || !onExpenseUpdate) return;
    const session = searchSessionRef.current;
    await onExpenseUpdate(selectedExpense.id, updates, selectedExpense.aggregateVersion);
    void refreshSearch(session);
  };

  const handleDelete = async (id: string) => {
    if (!onDelete) return;
    if (!selectedExpense || selectedExpense.id !== id) throw new Error('삭제할 거래의 버전을 찾을 수 없습니다.');
    const session = searchSessionRef.current;
    await onDelete(id, selectedExpense.aggregateVersion);
    void refreshSearch(session);
  };

  const handleSplitExpense = async (expense: Expense, splits: SplitItem[]) => {
    if (!onSplitExpense) return;
    const session = searchSessionRef.current;
    await onSplitExpense(expense, splits);
    void refreshSearch(session);
  };

  const handleSplitMonths = async (months: number) => {
    if (!selectedExpense || !onDelete) return;
    const session = searchSessionRef.current;
    await runSplitMonthsAction({
      expense: selectedExpense,
      months,
      onSuccess: () => refreshSearch(session),
      alertFn: (message) => void showAlert(message),
    });
  };

  const handleCancelSplitGroup = async () => {
    if (!selectedExpense) return;
    const session = searchSessionRef.current;
    await runCancelSplitGroupAction({
      expense: selectedExpense,
      onSuccess: () => refreshSearch(session),
      alertFn: (message) => void showAlert(message),
    });
  };

  const handleUpdateSplitGroup = async (newMonths: number) => {
    if (!selectedExpense) return;
    const session = searchSessionRef.current;
    await runUpdateSplitGroupAction({
      expense: selectedExpense,
      newMonths,
      onSuccess: () => refreshSearch(session),
      alertFn: (message) => void showAlert(message),
    });
  };

  const handleSaveSplitFromModal = (splits: SplitItem[]): Promise<void> | void => {
    if (!splitExpense) return;
    return handleSplitExpense(splitExpense, splits);
  };

  useEffect(() => {
    setResultKey(queryKey);
    setResults([]);
    refreshScrollTopRef.current = null;
    setSearchError('');
    const session = searchSessionRef.current;
    if (!keyword.trim() || !session) {
      setIsSearching(false);
      setExpandedMonth(null);
      return;
    }

    setIsSearching(true);
    let cancelled = false;
    let projection: ExpenseProjectionSubscription | undefined;
    let refresh: (() => Promise<void>) | undefined;
    void import('@/lib/expenseService').then(({
      createExpenseSearchMatcher,
      searchExpenses,
      subscribeToExpenseProjection,
    }) => {
      if (cancelled) return;
      const matchesSearch = createExpenseSearchMatcher(keyword);
      const currentProjection = subscribeToExpenseProjection(
        setResults,
        (expense) =>
          expense.transactionType === transactionType
          && matchesSearch(expense)
      );
      projection = currentProjection;
      projectionRef.current = currentProjection;

      const runSearch = async (preserveView: boolean) => {
        const requestId = ++searchRequestIdRef.current;
        const isCurrentRequest = () => !cancelled
          && searchSessionRef.current === session
          && requestId === searchRequestIdRef.current
          && projectionRef.current === projection;
        setIsSearching(true);
        setSearchError('');
        try {
          const searchResults = await searchExpenses(keyword, {
            transactionType, sourceWindow: session.sourceWindow, isCurrent: isCurrentRequest,
          });
          if (!isCurrentRequest()) return;
          if (preserveView) refreshScrollTopRef.current = resultsContainerRef.current?.scrollTop ?? null;
          // 검색창의 준비된 source는 재사용되므로 새로운 서버 확인으로 세지 않는다.
          currentProjection.publish(searchResults, 'cache');
          if (preserveView) {
            setExpandedMonth(currentMonth => currentMonth === null
              || searchResults.some(expense => expense.date.substring(0, 7) === currentMonth)
              ? currentMonth : null);
          } else {
            setExpandedMonth(searchResults[0]?.date.substring(0, 7) ?? null);
          }
        } catch (error) {
          if (isCurrentRequest()) {
            setSearchError(error instanceof Error ? error.message : '검색 결과를 불러오지 못했습니다.');
          }
        } finally {
          if (isCurrentRequest()) {
            setIsSearching(false);
          }
        }
      };
      refresh = () => runSearch(true);
      session.refresh = refresh;
      void runSearch(false);
    }).catch(() => {
      if (cancelled || searchSessionRef.current !== session) return;
      setIsSearching(false);
      setSearchError('검색을 시작하지 못했습니다. 다시 시도해 주세요.');
    });

    return () => {
      cancelled = true;
      searchRequestIdRef.current += 1;
      if (session.refresh === refresh) session.refresh = undefined;
      if (projectionRef.current === projection) projectionRef.current = null;
      projection?.dispose();
    };
  }, [keyword, transactionType, queryKey]);

  return (
    <>
      {keyword.trim() && (
        <div ref={resultsContainerRef} className="overflow-y-auto overscroll-contain scroll-pt-12 px-3 pb-1.5" aria-busy={queryChanged || isSearching}>
          {(queryChanged || !searchError || results.length > 0) && <SearchResultList
            keyword={keyword}
            results={queryChanged ? [] : results}
            isSearching={queryChanged || isSearching}
            expandedMonth={expandedMonth}
            onExpandedMonthChange={setExpandedMonth}
            onExpenseClick={setSelectedExpense}
            transactionType={transactionType}
          />}
          {!queryChanged && searchError && <p role="alert" className="py-2 text-sm text-red-600">{searchError}</p>}
        </div>
      )}
      {selectedExpense && (
        <ExpenseEditModal
          key={editorKey}
          expense={selectedExpense}
          availableTags={Array.from(new Set([...availableTags, ...results.flatMap((expense) => expense.tags ?? [])]))}
          isOpen={!!selectedExpense}
          onClose={() => setSelectedExpense(null)}
          onSave={handleSaveEdit}
          onOpenSplit={
            transactionType === 'expense' && onSplitExpense ? () => setSplitExpense(selectedExpense) : undefined
          }
          onSplitMonths={
            transactionType === 'expense' && onDelete ? (months) => void handleSplitMonths(months) : undefined
          }
          onCancelSplitGroup={
            transactionType === 'expense' && selectedExpense.splitGroupId
              ? () => void handleCancelSplitGroup()
              : undefined
          }
          onRestoreItemSplit={selectedExpense.derivedFromTransactionId ? () => {
            const session = searchSessionRef.current;
            return runRestoreItemSplitAction(selectedExpense, () => refreshSearch(session));
          } : undefined}
          onUpdateSplitGroup={
            transactionType === 'expense' && selectedExpense.splitGroupId
              ? (newMonths) => void handleUpdateSplitGroup(newMonths)
              : undefined
          }
          onDelete={onDelete ? () => handleDelete(selectedExpense.id) : undefined}
          transactionType={transactionType}
        />
      )}

      {splitExpense && (
        <ExpenseSplitModal
          expense={splitExpense}
          isOpen={!!splitExpense}
          onClose={() => setSplitExpense(null)}
          onSave={handleSaveSplitFromModal}
        />
      )}
    </>
  );
}
