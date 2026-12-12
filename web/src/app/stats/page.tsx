'use client';

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ReceiptText } from 'lucide-react';
import WinterPageHeader from '@/components/WinterPageHeader';
import DonutChart from '@/components/DonutChart';
import MonthlyTrendChart from '@/components/MonthlyTrendChart';
import PeriodSelector, { PeriodPreset } from '@/components/stats/PeriodSelector';
import CategoryExpenseModal from '@/components/stats/CategoryExpenseModal';
import ExpenseEditModal from '@/components/expense/ExpenseEditModal';
import { useExpenseEditor } from '@/components/expense/hooks/useExpenseEditor';
import { Expense, Category } from '@/types/expense';
import { updateExpense, deleteExpense } from '@/lib/expenseService';
import { loadExpenseStatistics, peekExpenseStatistics, type ExpenseStatisticsQuery } from '@/platform/reporting/expenseStatisticsCache';
import { expenseStatisticsActorKey, getExpenseStatisticsRevision, subscribeExpenseStatisticsInvalidation } from '@/platform/reporting/expenseStatisticsInvalidation';
import { getClientSessionScope } from '@/composition/clientSessionScope';
import { ANDROID_NATIVE_RESUME_EVENT } from '@/platform/android-host/androidLifecycleEvents';
import { resolveExpenseStatisticsPeriod } from '@/features/reporting/statisticsPeriod';
import { ExpenseUpdates } from '@/lib/utils/expenseForm';
import { useCategoryContext } from '@/contexts/CategoryContext';
import { useHousehold } from '@/contexts/HouseholdContext';

const DEFAULT_CATEGORY_KEYS = ['food', 'living', 'childcare'];

export default function StatsPage() {
  const [periodPreset, setPeriodPreset] = useState<PeriodPreset>('1year');
  const [customStartDate, setCustomStartDate] = useState('');
  const [customEndDate, setCustomEndDate] = useState('');
  const [readState, setReadState] = useState<{ key: string; expenses?: Expense[]; loading: boolean; error: boolean }>({ key: '', loading: true, error: false });
  const firstRead = useRef(true);
  const lastQueryRevision = useRef(0);
  const [queryRevision, setQueryRevision] = useState(0);
  const [selectedCategory, setSelectedCategory] = useState<Category | null>(null);
  const { expense: editingExpense, selectExpense: setEditingExpense, editorKey } = useExpenseEditor();
  const [modalScope, setModalScope] = useState('');

  const { activeCategories } = useCategoryContext();
  const { householdKey, currentMember, isSessionVerified = true, remoteReadEpoch = 0 } = useHousehold();
  const scope = getClientSessionScope();
  const actorKey = expenseStatisticsActorKey(scope);
  const categorySelectionKey = JSON.stringify([actorKey, householdKey, remoteReadEpoch]);
  const hasCurrentCategoryCatalog = activeCategories.length > 0
    && activeCategories.every(category => category.householdId === householdKey);
  const initialCategories = useMemo(() => {
    if (!hasCurrentCategoryCatalog) return new Set<string>();
    const budgetedKeys = activeCategories.filter(category => category.budget !== null).map(category => category.key);
    return new Set(budgetedKeys.length > 0 ? budgetedKeys
      : DEFAULT_CATEGORY_KEYS.filter(key => activeCategories.some(category => category.key === key)));
  }, [activeCategories, hasCurrentCategoryCatalog]);
  const [categorySelection, setCategorySelection] = useState<{ key: string; enabled: Set<string> } | undefined>(() =>
    hasCurrentCategoryCatalog ? { key: categorySelectionKey, enabled: initialCategories } : undefined);
  const enabledCategories = categorySelection?.key === categorySelectionKey ? categorySelection.enabled : initialCategories;
  const setEnabledCategories = useCallback((enabled: Set<string>) => setCategorySelection({ key: categorySelectionKey, enabled }), [categorySelectionKey]);
  const revision = useSyncExternalStore(subscribeExpenseStatisticsInvalidation, getExpenseStatisticsRevision, () => 0);
  const { startDate, endDate, error: periodError } = useMemo(() => resolveExpenseStatisticsPeriod(periodPreset, customStartDate, customEndDate), [periodPreset, customStartDate, customEndDate]);
  const query = useMemo<ExpenseStatisticsQuery | undefined>(() => scope && scope.householdId === householdKey
    && (scope.accessMode === 'administrator-readonly' || scope.memberId === currentMember?.id) && isSessionVerified && !periodError
    ? { scope, remoteReadEpoch, revision, startDate, endDate } : undefined,
  [scope, householdKey, currentMember?.id, isSessionVerified, periodError, remoteReadEpoch, revision, startDate, endDate]);
  const requestKey = JSON.stringify([actorKey, householdKey, currentMember?.id, isSessionVerified, remoteReadEpoch, revision, startDate, endDate, periodError, queryRevision]);
  const cached = useMemo(() => query ? peekExpenseStatistics(query) : undefined, [query, queryRevision]);
  const currentRead = readState.key === requestKey ? readState : undefined;
  const expenses = currentRead?.expenses ?? cached ?? [];
  const hasResult = currentRead?.expenses !== undefined || cached !== undefined;
  const readError = currentRead?.error ?? false;
  const isLoading = !periodError && !readError && (!query || !hasResult);
  const isRefreshing = !!query && hasResult && !!currentRead?.loading;
  const modalKey = JSON.stringify([actorKey, householdKey, currentMember?.id, isSessionVerified, remoteReadEpoch, startDate, endDate, periodError]);
  const canShowModals = !!query && modalScope === modalKey;

  useEffect(() => { setEditingExpense(null); setSelectedCategory(null); }, [modalKey, setEditingExpense]);

  useEffect(() => {
    if (!hasCurrentCategoryCatalog) return;
    // Freeze the first catalog selection for this visit, preserving user toggles.
    // The first chart render already uses this exact Set, including cached re-entry.
    setCategorySelection(previous => previous?.key === categorySelectionKey ? previous
      : { key: categorySelectionKey, enabled: initialCategories });
  }, [hasCurrentCategoryCatalog, categorySelectionKey, initialCategories]);

  const handleCategoryClick = useCallback((category: Category) => {
    setModalScope(modalKey);
    setSelectedCategory(category);
  }, [modalKey]);

  const handleSaveEdit = async (expense: Expense, updates: ExpenseUpdates, rememberForNextTime = false) => {
    // Successful ledger commands already update the shared statistics revision.
    setSelectedCategory(null);
    await updateExpense(expense.id, updates, expense.aggregateVersion, rememberForNextTime);
  };

  const handleDeleteExpense = async (expense: Expense) => {
    setSelectedCategory(null);
    await deleteExpense(expense.id, expense.aggregateVersion);
  };

  useEffect(() => {
    let active = true;
    if (!query) return;
    // Re-entry and device resume show the last complete source immediately, then verify it.
    const force = firstRead.current || lastQueryRevision.current !== queryRevision;
    firstRead.current = false;
    lastQueryRevision.current = queryRevision;
    setReadState({ key: requestKey, expenses: cached, loading: true, error: false });
    void loadExpenseStatistics(query, force).then(result => {
      if (active) setReadState({ key: requestKey, expenses: result, loading: false, error: false });
    }, () => {
      if (active) setReadState({ key: requestKey, expenses: cached, loading: false, error: true });
    });
    return () => { active = false; };
  }, [query, requestKey, queryRevision, cached]);

  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === 'visible') setQueryRevision(value => value + 1);
    };
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    window.addEventListener('pageshow', refresh);
    window.addEventListener('online', refresh);
    window.addEventListener(ANDROID_NATIVE_RESUME_EVENT, refresh);
    return () => {
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('pageshow', refresh);
      window.removeEventListener('online', refresh);
      window.removeEventListener(ANDROID_NATIVE_RESUME_EVENT, refresh);
    };
  }, []);

  const totalAmount = useMemo(() => expenses.reduce((sum, expense) => sum + expense.amount, 0), [expenses]);

  const periodLabel = useMemo(() => {
    if (!startDate || !endDate) {
      return '';
    }

    return `${startDate.slice(0, 4)}.${Number(startDate.slice(5, 7))} - ${endDate.slice(0, 4)}.${Number(endDate.slice(5, 7))}`;
  }, [startDate, endDate]);

  return (
    <main className="winter-page min-h-screen px-4 md:px-6 lg:px-8">
      <div className="mx-auto max-w-4xl">
        <WinterPageHeader title="지출 통계" />

        <div className="space-y-6">
          <div className="winter-summary winter-holly">
            <div className="flex flex-wrap items-center justify-between gap-x-3 pr-7">
              <span className="winter-summary-label"><ReceiptText aria-hidden />총 지출</span>
              <span className="text-[13px] tabular-nums text-slate-500">{periodLabel}</span>
            </div>
            <div className="flex flex-wrap items-baseline gap-x-3">
              {isLoading ? (
                <span className="text-lg text-slate-400">로딩중...</span>
              ) : periodError || readError ? <span>조회 실패</span> : expenses.length === 0 ? <span>데이터 없음</span> : (
                <output aria-label="총 지출" className="winter-total">{totalAmount.toLocaleString()}원</output>
              )}
              <p role="status" className="text-xs text-slate-500">{isRefreshing ? '최신 내역 확인 중...' : ''}</p>
            </div>
            <PeriodSelector
              periodPreset={periodPreset}
              onPresetChange={setPeriodPreset}
              customRange={{
                startDate: customStartDate,
                endDate: customEndDate,
                onStartDateChange: setCustomStartDate,
                onEndDateChange: setCustomEndDate,
              }}
            />
            {(periodError || readError) && <p role="alert" className="mt-3 text-sm text-red-600">{periodError ?? '통계를 불러오지 못했습니다.'}{readError && <button type="button" className="ml-3 underline" onClick={() => setQueryRevision(value => value + 1)}>다시 시도</button>}</p>}
          </div>

          <div className="rounded-2xl bg-white p-4 shadow-sm">
            <h3 className="winter-trend-title">월별 지출 추이</h3>
            {isLoading ? (
              <div className="flex h-72 items-center justify-center text-slate-400">로딩중...</div>
            ) : periodError || readError ? (
              <div className="flex h-72 items-center justify-center text-slate-400">조회 실패</div>
            ) : expenses.length > 0 ? (
              <MonthlyTrendChart
                key={modalKey}
                expenses={expenses}
                startDate={startDate}
                endDate={endDate}
                enabledCategories={enabledCategories}
                onCategoryToggle={setEnabledCategories}
              />
            ) : (
              <div className="flex h-72 items-center justify-center text-slate-400">데이터가 없습니다</div>
            )}
          </div>

          <div className="winter-holly rounded-2xl bg-white p-4 shadow-sm">
            <h3 className="mb-4 text-[17px] font-bold tracking-tight text-[#192635]">카테고리별 비중</h3>
            <div className="min-h-64">
              {expenses.length > 0 ? (
                <DonutChart expenses={expenses} onCategoryClick={handleCategoryClick} />
              ) : (
                <div className="flex h-64 items-center justify-center text-slate-400">
                  {isLoading ? '로딩중...' : periodError || readError ? '조회 실패' : '데이터가 없습니다'}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {canShowModals && selectedCategory ? (
        <CategoryExpenseModal
          category={selectedCategory}
          expenses={expenses}
          onClose={() => setSelectedCategory(null)}
          onExpenseClick={setEditingExpense}
        />
      ) : null}

      {canShowModals && editingExpense ? (
        <ExpenseEditModal
          key={editorKey}
          expense={editingExpense}
          isOpen={!!editingExpense}
          onClose={() => setEditingExpense(null)}
          onSave={(updates, remember) => handleSaveEdit(editingExpense, updates, remember)}
          allowRememberMerchant
          onDelete={() => handleDeleteExpense(editingExpense)}
          transactionType="expense"
        />
      ) : null}
    </main>
  );
}
