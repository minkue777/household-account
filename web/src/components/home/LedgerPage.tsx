'use client';

import { type ComponentProps, useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { useLedgerHomeReadiness } from '@/features/ledger/useLedgerHomeReadiness';
import { useLedgerEditLink } from '@/features/ledger/useLedgerEditLink';
import Calendar from '@/components/Calendar';
import CalendarLights from '@/components/CalendarLights';
import CategorySummary from '@/components/CategorySummary';
import CategoryDetailModal from '@/components/CategoryDetailModal';
import LocalCurrencyModal from '@/components/LocalCurrencyModal';
import { Expense, TransactionType } from '@/types/expense';
import { useHomePreferences } from '@/features/home-preferences/homePreferences';
import BalanceCards from '@/components/BalanceCards';
import HomeHeader, { headerMascot } from '@/components/HomeHeader';
import SearchModal from '@/components/search/SearchModal';
import AppLoadingScreen from '@/components/AppLoadingScreen';
import { deferHomeContent } from './deferredHomeContent';
import type { SplitItem } from '@/lib/expenseService';
import type { AddExpenseDraft } from '@/components/expense/AddExpenseModal';
import { getClientSessionScope, type ClientSessionScope } from '@/composition/clientSessionScope';
import { isCommandUpdateRequired } from '@/platform/functions-api/commandUpdateRequired';
import { getSeoulCalendarParts } from '@/lib/utils/date';
import { groupLedgerByDate } from '@/features/ledger/domain/ledgerDays';
import { orderLedgerTransactions } from '@/features/ledger/domain/ledgerTransactionOrder';
import { useHousehold } from '@/contexts/HouseholdContext';
import { useAppDialog } from '@/contexts/AppDialogContext';
import { useCategoryContext } from '@/contexts/CategoryContext';
import { useLedgerReadModel } from '@/contexts/LedgerReadModelContext';
import { scheduleAfterWebFirstHomeCompletePaint } from '@/platform/performance/webStartupPerformance';
import { useStartupDisplayReady } from '@/contexts/StartupDisplayContext';
import { deviceBindings } from '@/platform/privacy/deviceBinding';

const AddExpenseModal = deferHomeContent(
  () => import(/* webpackChunkName: "home-add-expense" */ '@/components/expense/AddExpenseModal'), '내역 추가',
);
const ExpenseSplitModal = deferHomeContent(
  () => import('@/components/expense/ExpenseSplitModal'), '지출 내역 분리',
);
const ExpenseDetail = deferHomeContent(
  () => import(/* webpackChunkName: "home-expense-detail" */ '@/components/expense/ExpenseDetail'), '날짜별 내역',
);
const IncomeSummaryModal = deferHomeContent(
  () => import(/* webpackChunkName: "home-income-summary" */ '@/components/expense/IncomeSummaryModal'), '수입 내역',
);

interface LedgerPageProps {
  transactionType: TransactionType;
}

type LedgerInput = { session: ClientSessionScope | undefined } & (
  | { kind: 'add'; draft?: AddExpenseDraft }
  | { kind: 'split'; expense: Expense; splits: SplitItem[] }
);

const FIRST_HOME_DATA_TIMEOUT_MS = 20_000;

export default function LedgerPage({ transactionType }: LedgerPageProps) {
  const startupDisplayReady = useStartupDisplayReady();
  useEffect(() => scheduleAfterWebFirstHomeCompletePaint(() => {
    // Optional code preparation: a failed preload is retried on actual first use.
    void ExpenseDetail.preload().catch(() => {});
  }, { idleTimeoutMs: 1_000 }), []);
  const isIncome = transactionType === 'income';
  const {
    householdKey,
    isSessionVerified = true,
  } = useHousehold();
  const {
    isLoading: categoriesLoading,
    serverSnapshotReady: categoriesServerSnapshotReady,
    readError: categoriesError,
  } = useCategoryContext();

  const [currentYear, setCurrentYear] = useState(() => getSeoulCalendarParts().year);
  const [currentMonth, setCurrentMonth] = useState(() => getSeoulCalendarParts().month);
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const session = getClientSessionScope();
  const [input, setInput] = useState<LedgerInput>();
  const [unsaved, setUnsaved] = useState<LedgerInput[]>([]);
  const modal = input?.session === session ? input : undefined;
  const recoverable = unsaved.find(item => item.session === session);
  const [showSearchModal, setShowSearchModal] = useState(false);
  const [searchKeyword, setSearchKeyword] = useState('');
  const [autoEditExpenseId, setAutoEditExpenseId] = useState<string | null>(null);
  const [incomeSummaryMode, setIncomeSummaryMode] = useState<'monthly' | 'yearly' | null>(null);
  const { configuration: homeSummaryConfig, ready: preferencesReady, error: preferencesError } = useHomePreferences();
  const needsYearlyTotal =
    isIncome ||
    homeSummaryConfig.leftCard === 'yearlySpent' ||
    homeSummaryConfig.rightCard === 'yearlySpent';
  const {
    expenses,
    displayedHousehold,
    setDisplayedHousehold,
    yearSummary: { expenses: yearlyExpenses, total: yearlyTotal, error: yearlyError },
    isLoading,
    serverSnapshotReady,
    readError,
    localCurrencyBalance,
    localCurrencySettled,
    localCurrencyReady,
    readRefreshKey,
    prefetchAdjacentPeriods,
  } = useLedgerReadModel({
    year: currentYear,
    month: currentMonth,
    transactionType,
    needsYearlyTotal,
  });

  // 첫 가계부는 연간 합계까지 기다리고, 같은 가구의 내부 이동은 이미 연 홈을 유지합니다.
  const homeReady = isSessionVerified && serverSnapshotReady && categoriesServerSnapshotReady
    && localCurrencyReady && preferencesReady && (!needsYearlyTotal || yearlyTotal !== null);
  const homeVisible = isSessionVerified && householdKey !== null
    && ((homeReady && startupDisplayReady) || displayedHousehold === householdKey);
  const prepareYear = !isIncome && homeReady && homeVisible && expenses.length >= 40;
  useEffect(() => {
    if (!prepareYear || !session || !deviceBindings.has(session) || typeof indexedDB === 'undefined') return;
    const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
    if (connection?.saveData) return;
    let active = true;
    const cancel = scheduleAfterWebFirstHomeCompletePaint(() => {
      void import('@/features/ledger/application/deviceLedgerRead').then(({ prepareDeviceLedgerYear }) => {
        if (active && document.visibilityState === 'visible') return prepareDeviceLedgerYear(session);
      }).catch(() => { /* 실제 조회는 독립적으로 권한을 확인합니다. */ });
    }, { idleTimeoutMs: 2_000 });
    return () => { active = false; cancel(); };
  }, [prepareYear, session]);
  useLayoutEffect(() => {
    setDisplayedHousehold(current => {
      if (!isSessionVerified) return null;
      if (homeReady && startupDisplayReady) return householdKey;
      return current === householdKey ? current : null;
    });
  }, [homeReady, householdKey, isSessionVerified, startupDisplayReady, setDisplayedHousehold]);
  const [timedOutHousehold, setTimedOutHousehold] = useState<string | null>(null);
  useEffect(() => {
    setTimedOutHousehold(null);
    if (!isSessionVerified || !householdKey || homeVisible) return;
    const timer = setTimeout(() => setTimedOutHousehold(householdKey), FIRST_HOME_DATA_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [householdKey, homeVisible, isSessionVerified]);
  const initialReadFailed = readError != null || categoriesError != null || preferencesError
    || (localCurrencySettled && !localCurrencyReady) || (needsYearlyTotal && yearlyError)
    || (householdKey !== null && timedOutHousehold === householdKey);
  const needsTags = !isIncome && (modal?.kind === 'add' || showSearchModal || selectedDate !== null);
  const availableTags = useMemo(() => {
    if (!needsTags) return [];
    const tags = new Set<string>();
    for (const source of [expenses, yearlyExpenses]) {
      for (const expense of source) expense.tags?.forEach(tag => tags.add(tag));
    }
    return Array.from(tags);
  }, [expenses, yearlyExpenses, needsTags]);
  const openTagSearch = (tag: string) => {
    setSearchKeyword(`#${tag}`);
    setShowSearchModal(true);
  };
  useLedgerHomeReadiness({
    visible: homeVisible,
    periodKey: `${transactionType}:${currentYear}:${currentMonth}`,
    ledgerReady: serverSnapshotReady, categoriesLoading, categoriesReady: categoriesServerSnapshotReady,
    currencySettled: localCurrencySettled, currencyReady: localCurrencyReady,
    yearSummaryReady: !needsYearlyTotal || yearlyTotal !== null, yearSummaryRequired: needsYearlyTotal,
    readRefreshKey, prefetchAdjacentPeriods,
  });
  const openExpense = useCallback((expense: Expense) => {
    const [year, month] = expense.date.split('-').map(Number);
    setCurrentYear(year);
    setCurrentMonth(month);
    setSelectedDate(expense.date);
    setAutoEditExpenseId(expense.id);
  }, []);
  const editLinkError = useLedgerEditLink({
    expenses, ready: serverSnapshotReady, householdKey, transactionType, openExpense,
  });

  const ledgerDays = useMemo(() => groupLedgerByDate(expenses), [expenses]);
  const selectedDay = selectedDate ? ledgerDays.get(selectedDate) : undefined;
  const selectedDateExpenses = useMemo(
    () => selectedDay ? orderLedgerTransactions(selectedDay.expenses) : [],
    [selectedDay]
  );

  const handlePrevMonth = () => {
    if (currentMonth === 1) {
      setCurrentYear(currentYear - 1);
      setCurrentMonth(12);
    } else {
      setCurrentMonth(currentMonth - 1);
    }
    setSelectedDate(null);
  };

  const handleNextMonth = () => {
    if (currentMonth === 12) {
      setCurrentYear(currentYear + 1);
      setCurrentMonth(1);
    } else {
      setCurrentMonth(currentMonth + 1);
    }
    setSelectedDate(null);
  };

  const handleDateClick = (date: string) => {
    setSelectedDate(selectedDate === date ? null : date);
  };

  const handleYearMonthChange = (newYear: number, newMonth: number) => {
    setCurrentYear(newYear);
    setCurrentMonth(newMonth);
    setSelectedDate(null);
  };

  const handleMonthlyIncomeClick = () => {
    if (!isIncome) {
      return;
    }

    setIncomeSummaryMode('monthly');
  };

  const handleYearlyIncomeClick = () => {
    if (!isIncome) {
      return;
    }

    setIncomeSummaryMode('yearly');
  };

  const handleExpenseUpdate = async (
    expenseId: string,
    data: { amount?: number; memo?: string; category?: string; merchant?: string; date?: string; tags?: string[] },
    expectedVersion?: number,
    rememberForNextTime = false
  ) => {
    const version = expectedVersion ?? expenses.find(item => item.id === expenseId)?.aggregateVersion
      ?? yearlyExpenses.find(item => item.id === expenseId)?.aggregateVersion;
    if (version === undefined) throw new Error('수정할 거래의 최신 버전을 찾을 수 없습니다.');
    const { updateExpense } = await import('@/lib/expenseService');
    if (session !== getClientSessionScope()) return;
    await updateExpense(expenseId, data, version, rememberForNextTime);
  };

  const handleAddExpense = async (
    merchant: string,
    amount: number,
    category: string,
    date: string,
    memo?: string,
    splitMonths?: number,
    tags?: string[]
  ) => {
    const { addManualExpense, addManualMonthlySplit } = await import('@/lib/expenseService');
    if (session !== getClientSessionScope()) return;
    if (splitMonths && splitMonths > 1) {
      await addManualMonthlySplit(merchant, amount, category, date, splitMonths, memo, ...(tags ? [tags] : []));
      return;
    }

    await addManualExpense(merchant, amount, category, date, memo, transactionType, ...(tags ? [tags] : []));
  };

  const handleDeleteExpense = async (expenseId: string, expectedVersion?: number) => {
    const version = expectedVersion ?? expenses.find(item => item.id === expenseId)?.aggregateVersion
      ?? yearlyExpenses.find(item => item.id === expenseId)?.aggregateVersion;
    if (version === undefined) throw new Error('삭제할 거래의 최신 버전을 찾을 수 없습니다.');
    const { deleteExpense } = await import('@/lib/expenseService');
    if (session !== getClientSessionScope()) return;
    await deleteExpense(expenseId, version);
  };

  const handleSplitExpense = async (expense: Expense, splits: SplitItem[]) => {
    const { splitExpense } = await import('@/lib/expenseService');
    if (session !== getClientSessionScope()) return;
    try {
      await splitExpense(expense, splits);
    } catch (error) {
      if (isCommandUpdateRequired(error) && session === getClientSessionScope()) {
        setUnsaved(current => [...current, { kind: 'split', session, expense, splits }]);
      }
      throw error;
    }
  };

  const handleMergeExpenses = async (targetExpense: Expense, sourceExpense: Expense) => {
    const { mergeExpenses } = await import('@/lib/expenseService');
    if (session !== getClientSessionScope()) return;
    await mergeExpenses(targetExpense, sourceExpense);
  };

  const handleUnmergeExpense = async (expense: Expense) => {
    const { unmergeExpense } = await import('@/lib/expenseService');
    if (session !== getClientSessionScope()) return;
    await unmergeExpense(expense);
  };

  if (!homeVisible) {
    if (!initialReadFailed) return (
      <>
        <AppLoadingScreen />
        {homeReady && !startupDisplayReady && <>
          <link rel="preload" as="image" href={headerMascot(isIncome ? '수입' : '지출')} />
          <link rel="preload" as="image" href="/winter/calendar-bow.svg" />
          {!isIncome && <link rel="preload" as="image" href="/winter/lamp.webp" />}
        </>}
      </>
    );
    return (
      <main className="flex min-h-[60vh] items-center justify-center p-4">
        <div role="alert" className="text-center text-sm text-slate-600">
          <p>가계부를 불러오지 못했습니다.</p>
          <button onClick={() => window.location.reload()} className="mt-3 rounded-lg px-4 py-2 text-blue-600 hover:bg-blue-50">다시 시도</button>
        </div>
      </main>
    );
  }

  return (
    <main className="winter-page min-h-screen px-4 md:px-6 lg:px-8" data-transaction-type={transactionType}>
      <div className="mx-auto max-w-7xl">
        <HomeHeader
          onSearchClick={() => { setSearchKeyword(''); setShowSearchModal(true); }}
          transactionType={transactionType}
        />

        {readError != null && serverSnapshotReady && (
          <div
            role="status"
            className="mb-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800"
          >
            최신 내역을 확인하지 못했습니다. 기존 내역을 유지한 채 연결을 복구하고 있습니다.
          </div>
        )}

        {recoverable && !modal && (
          <div role="status" className="mb-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            앱 갱신이 필요해 {isIncome ? '수입' : '지출'}을 저장하지 못했습니다.{' '}
            <button type="button" className="underline" onClick={() => {
              setInput(recoverable);
              setUnsaved(current => current.filter(item => item !== recoverable));
            }}>작성하던 입력 다시 열기</button>
          </div>
        )}
        {modal?.kind === 'split' && (
          <ExpenseSplitModal
            isOpen
            expense={modal.expense}
            initialSplits={modal.splits}
            onClose={() => setInput(undefined)}
            onSave={splits => handleSplitExpense(modal.expense, splits)}
          />
        )}
        {modal?.kind === 'add' && (
          <AddExpenseModal
            isOpen={true}
            initialDraft={modal.draft}
            onUpdateRequired={draft => {
              if (session === getClientSessionScope()) setUnsaved(current => [...current, { kind: 'add', session, draft }]);
            }}
            onClose={() => setInput(undefined)}
            onAdd={handleAddExpense}
            availableTags={availableTags}
            selectedDate={selectedDate}
            transactionType={transactionType}
          />
        )}

        {editLinkError && <p role="alert" className="text-sm text-red-600">{editLinkError}</p>}
        {showSearchModal && (
          <SearchModal
            isOpen={true}
            initialKeyword={searchKeyword}
            availableTags={availableTags}
            onClose={() => setShowSearchModal(false)}
            onExpenseUpdate={handleExpenseUpdate}
            onDelete={handleDeleteExpense}
            onSplitExpense={handleSplitExpense}
            transactionType={transactionType}
          />
        )}

        <div className={`grid gap-x-6 gap-y-5 ${isIncome ? '' : 'lg:grid-cols-4'}`}>
          <LedgerBalanceCards
            key={householdKey}
            currentYear={currentYear}
            currentMonth={currentMonth}
            expenses={expenses}
            yearlySpent={yearlyTotal}
            summaryConfig={homeSummaryConfig}
            transactionType={transactionType}
            localCurrencyBalance={localCurrencyBalance}
            ledgerReady={serverSnapshotReady}
            categoriesReady={!categoriesLoading}
            localCurrencyReady={localCurrencyReady}
            sourceErrors={{ monthlySpent: readError != null, monthlyIncome: readError != null,
              monthlyRemainingBudget: readError != null || categoriesError != null,
              yearlySpent: yearlyError, yearlyIncome: yearlyError,
              localCurrencyBalance: localCurrencySettled && !localCurrencyReady }}
            className={isIncome
              ? 'order-1'
              : 'order-1 lg:col-span-3 lg:col-start-2 lg:row-start-1'}
            onExpenseClick={openExpense}
            onMonthlyIncomeClick={isIncome ? handleMonthlyIncomeClick : undefined}
            onYearlyIncomeClick={isIncome ? handleYearlyIncomeClick : undefined}
          />

          <div
            className={`winter-calendar order-2 ${isIncome ? '' : 'lg:col-span-3 lg:col-start-2 lg:row-start-2'}`}
          >
            <CalendarLights />
            <Calendar
              year={currentYear}
              month={currentMonth}
              ledgerDays={ledgerDays}
              onDateClick={handleDateClick}
              selectedDate={selectedDate}
              onPrevMonth={handlePrevMonth}
              onNextMonth={handleNextMonth}
              isLoading={isLoading}
              onYearMonthChange={handleYearMonthChange}
            />
          </div>

          {selectedDate && (
            <div className={isIncome
              ? 'order-3 min-w-0'
              : 'order-3 min-w-0 lg:col-span-3 lg:col-start-2 lg:row-start-3'}
            >
              <ExpenseDetail
                key={`${householdKey}-${transactionType}`}
                date={selectedDate}
                expenses={selectedDateExpenses}
                dayTotal={serverSnapshotReady ? selectedDay?.total ?? 0 : undefined}
                availableTags={availableTags}
                onTagClick={openTagSearch}
                onExpenseUpdate={handleExpenseUpdate}
                onDelete={handleDeleteExpense}
                onAddExpense={() => setInput({ kind: 'add', session })}
                onSplitExpense={handleSplitExpense}
                onMergeExpenses={isIncome ? undefined : handleMergeExpenses}
                onUnmergeExpense={isIncome ? undefined : handleUnmergeExpense}
                autoEditExpenseId={autoEditExpenseId}
                onAutoEditHandled={() => setAutoEditExpenseId(null)}
                transactionType={transactionType}
              />
            </div>
          )}

          {!isIncome && (
            <LedgerCategorySummary
              key={`categories-${householdKey}`}
              currentMonth={currentMonth}
              expenses={expenses}
              loading={isLoading || categoriesLoading}
              failed={!!readError}
              onExpenseClick={openExpense}
            />
          )}
        </div>
      </div>

      {isIncome && incomeSummaryMode && (
        <IncomeSummaryModal
          key={householdKey}
          isOpen={true}
          mode={incomeSummaryMode}
          expenses={incomeSummaryMode === 'monthly' ? expenses : yearlyExpenses}
          currentYear={currentYear}
          currentMonth={currentMonth}
          onClose={() => setIncomeSummaryMode(null)}
          onExpenseUpdate={handleExpenseUpdate}
          onDelete={handleDeleteExpense}
        />
      )}
    </main>
  );
}

// 날짜별 내역 코드가 늦게 와도 목록을 유지하고, 닫거나 다른 항목을 누르면 이전 선택을 무시한다.
function useSummarySelection(expenses: Expense[], openExpense: (expense: Expense) => void) {
  const [selection, select] = useState<string | null>(null);
  const [pending, setPending] = useState<{ id: string; session: ClientSessionScope | undefined } | null>(null);
  const { showAlert } = useAppDialog();

  useLayoutEffect(() => {
    if (!pending) return;
    let active = true;
    const current = () => active && pending.session === getClientSessionScope();
    void ExpenseDetail.preload().then(() => {
      if (!current()) return;
      setPending(null);
      const expense = expenses.find(item => item.id === pending.id);
      if (!expense) return;
      select(null);
      openExpense(expense);
    }, () => {
      if (!current()) return;
      setPending(null);
      void showAlert('수정 화면을 열지 못했습니다. 항목을 다시 눌러 주세요.');
    });
    return () => { active = false; };
  }, [pending, expenses, openExpense, showAlert]);

  return {
    selection, select,
    close: () => { setPending(null); select(null); },
    edit: (expense: Expense) => setPending({ id: expense.id, session: getClientSessionScope() }),
  };
}

function LedgerBalanceCards({ onExpenseClick, ...props }: ComponentProps<typeof BalanceCards> & {
  onExpenseClick: (expense: Expense) => void;
}) {
  const { selection: currency, select, close, edit } = useSummarySelection(props.expenses, onExpenseClick);
  const canOpen = props.transactionType === 'expense';
  return <>
    <BalanceCards {...props} onLocalCurrencyClick={canOpen ? select : undefined} />
    {canOpen && currency && (
      <LocalCurrencyModal
        currencyType={currency}
        expenses={props.expenses}
        currentMonth={props.currentMonth}
        onClose={close}
        onExpenseClick={edit}
      />
    )}
  </>;
}

function LedgerCategorySummary({ expenses, currentMonth, loading, failed, onExpenseClick }: {
  expenses: Expense[];
  currentMonth: number;
  loading: boolean;
  failed: boolean;
  onExpenseClick: (expense: Expense) => void;
}) {
  const { selection: category, select, close, edit } = useSummarySelection(expenses, onExpenseClick);
  return (
    <div className="ledger-summary-card ledger-category-card order-4 min-w-0 self-start lg:col-start-1 lg:row-span-3 lg:row-start-1">
      <h3 className="winter-category-title font-bold leading-[23px] tracking-[-0.035em]">{currentMonth}월 카테고리별 지출</h3>
      {loading || expenses.length > 0 ? (
        <CategorySummary
          expenses={expenses}
          ledgerLoading={loading}
          onCategoryClick={select}
        />
      ) : (
        <div className="py-4 text-center text-slate-400">
          {failed ? '가계부를 불러오지 못했습니다.' : '데이터가 없습니다'}
        </div>
      )}
      {category && (
        <CategoryDetailModal
          category={category}
          expenses={expenses}
          currentMonth={currentMonth}
          onClose={close}
          onExpenseClick={edit}
          transactionType="expense"
        />
      )}
    </div>
  );
}
