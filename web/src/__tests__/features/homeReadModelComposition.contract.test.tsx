import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import {
  LedgerReadModelProvider,
  useLedgerReadModel,
} from '@/contexts/LedgerReadModelContext';

const subscribeToMonthlyTransactions = jest.fn();
const subscribeToDateRangeExpenses = jest.fn();
const readMonthlyTransactionsForPrefetch = jest.fn();
const subscribeToLocalCurrencyBalance = jest.fn();
let mockPathname = '/';
let mockRemoteReadEpoch = 0;

jest.mock('next/navigation', () => ({
  usePathname: () => mockPathname,
}));

jest.mock('@/contexts/HouseholdContext', () => ({
  useHousehold: () => ({
    householdKey: 'household-1',
    isSessionVerified: true,
    remoteReadEpoch: mockRemoteReadEpoch,
  }),
}));

jest.mock('@/lib/expenseService', () => ({
  subscribeToDateRangeExpenses: (...args: unknown[]) => subscribeToDateRangeExpenses(...args),
  subscribeToMonthlyTransactions: (...args: unknown[]) =>
    subscribeToMonthlyTransactions(...args),
  readMonthlyTransactionsForPrefetch: (...args: unknown[]) =>
    readMonthlyTransactionsForPrefetch(...args),
}));

jest.mock('@/lib/balanceService', () => ({
  subscribeToLocalCurrencyBalance: (...args: unknown[]) =>
    subscribeToLocalCurrencyBalance(...args),
}));

function ReadModelConsumer({
  testId,
  month = 7,
  transactionType = 'expense',
  needsYearlyTotal = false,
}: {
  testId: string;
  month?: number;
  transactionType?: 'expense' | 'income';
  needsYearlyTotal?: boolean;
}) {
  const model = useLedgerReadModel({
    year: 2026,
    month,
    transactionType,
    needsYearlyTotal,
  });
  return (
    <>
      <output
        data-testid={testId}
        data-loading={String(model.isLoading)}
        data-ready={String(model.serverSnapshotReady)}
        data-count={String(model.expenses.length)}
        data-year-total={model.yearSummary.total ?? ''}
        data-ids={model.expenses.map(({ id }) => id).join(',')}
        data-balance={String(model.localCurrencyBalance?.balance ?? '')}
        data-currency-ready={String(model.localCurrencyReady)}
        data-error={String(model.readError != null)}
        data-refresh-key={model.readRefreshKey}
      />
      <button
        type="button"
        data-testid={`${testId}-prefetch`}
        onClick={() => model.prefetchAdjacentPeriods()}
      >
        인접 월 준비
      </button>
    </>
  );
}

describe('홈 read model 합성 계약', () => {
  beforeEach(() => {
    mockPathname = '/';
    mockRemoteReadEpoch = 0;
    subscribeToMonthlyTransactions.mockReset();
    subscribeToDateRangeExpenses.mockReset();
    readMonthlyTransactionsForPrefetch.mockReset();
    subscribeToLocalCurrencyBalance.mockReset();
    readMonthlyTransactionsForPrefetch.mockResolvedValue([]);
    subscribeToMonthlyTransactions.mockImplementation(
      (
        _year: number,
        _month: number,
        callback: (items: unknown[]) => void
      ) => {
        callback([
          {
            id: 'expense-1',
            date: '2026-07-26',
            merchant: '가맹점',
            amount: 1_000,
            category: 'etc',
            transactionType: 'expense',
            aggregateVersion: 1,
          },
          {
            id: 'income-1',
            date: '2026-07-25',
            merchant: '급여',
            amount: 3_000_000,
            category: 'income',
            transactionType: 'income',
            aggregateVersion: 1,
          },
        ]);
        return jest.fn();
      }
    );
    subscribeToLocalCurrencyBalance.mockImplementation(
      (
        callback: (balance: {
          balance: number;
          currencyType: string;
          updatedAt: Date;
        }) => void
      ) => {
        callback({
          balance: 20_000,
          currencyType: 'gyeonggi',
          updatedAt: new Date('2026-07-26T00:00:00.000Z'),
        });
        return jest.fn();
      }
    );
  });

  it('같은 홈 화면의 소비자가 여럿이어도 월 원장과 지역화폐 구독은 각각 하나만 연다', async () => {
    render(
      <LedgerReadModelProvider>
        <ReadModelConsumer testId="mobile-view" />
        <ReadModelConsumer testId="desktop-view" />
      </LedgerReadModelProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId('mobile-view')).toHaveAttribute('data-count', '1');
      expect(screen.getByTestId('desktop-view')).toHaveAttribute('data-count', '1');
    });

    expect(subscribeToMonthlyTransactions).toHaveBeenCalledTimes(1);
    expect(subscribeToLocalCurrencyBalance).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('mobile-view')).toHaveAttribute('data-loading', 'false');
    expect(screen.getByTestId('mobile-view')).toHaveAttribute('data-balance', '20000');
  });

  it('내부 경로에서 소비자가 사라져도 월 원장과 지역화폐 구독을 유지하고 최신 값을 계속 받는다', async () => {
    const transactionCallbacks: Array<(items: unknown[]) => void> = [];
    const balanceCallbacks: Array<(balance: {
      balance: number;
      currencyType: string;
      updatedAt: Date;
    }) => void> = [];
    const unsubscribeTransactions = jest.fn();
    const unsubscribeBalance = jest.fn();

    subscribeToMonthlyTransactions.mockImplementation(
      (
        _year: number,
        _month: number,
        callback: (items: unknown[]) => void
      ) => {
        transactionCallbacks.push(callback);
        callback([{
          id: 'before-route-change',
          date: '2026-07-26',
          merchant: '이동 전 거래',
          amount: 1_000,
          category: 'etc',
          transactionType: 'expense',
          aggregateVersion: 1,
        }]);
        return unsubscribeTransactions;
      }
    );
    subscribeToLocalCurrencyBalance.mockImplementation(
      (
        callback: (balance: {
          balance: number;
          currencyType: string;
          updatedAt: Date;
        }) => void
      ) => {
        balanceCallbacks.push(callback);
        callback({
          balance: 20_000,
          currencyType: 'gyeonggi',
          updatedAt: new Date('2026-07-26T00:00:00.000Z'),
        });
        return unsubscribeBalance;
      }
    );

    const view = render(
      <LedgerReadModelProvider>
        <ReadModelConsumer testId="ledger-view" />
      </LedgerReadModelProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId('ledger-view')).toHaveAttribute(
        'data-ids',
        'before-route-change'
      );
      expect(screen.getByTestId('ledger-view')).toHaveAttribute(
        'data-balance',
        '20000'
      );
    });

    mockPathname = '/settings';
    view.rerender(
      <LedgerReadModelProvider>
        <div data-testid="settings-view" />
      </LedgerReadModelProvider>
    );

    expect(screen.queryByTestId('ledger-view')).not.toBeInTheDocument();
    expect(subscribeToMonthlyTransactions).toHaveBeenCalledTimes(1);
    expect(subscribeToLocalCurrencyBalance).toHaveBeenCalledTimes(1);
    expect(unsubscribeTransactions).not.toHaveBeenCalled();
    expect(unsubscribeBalance).not.toHaveBeenCalled();

    act(() => {
      transactionCallbacks[0]([{
        id: 'while-consumer-unmounted',
        date: '2026-07-27',
        merchant: '화면 밖에서 갱신된 거래',
        amount: 2_000,
        category: 'etc',
        transactionType: 'expense',
        aggregateVersion: 2,
      }]);
      balanceCallbacks[0]({
        balance: 18_000,
        currencyType: 'gyeonggi',
        updatedAt: new Date('2026-07-27T00:00:00.000Z'),
      });
    });

    mockPathname = '/';
    view.rerender(
      <LedgerReadModelProvider>
        <ReadModelConsumer testId="ledger-view" />
      </LedgerReadModelProvider>
    );

    expect(screen.getByTestId('ledger-view')).toHaveAttribute(
      'data-ids',
      'while-consumer-unmounted'
    );
    expect(screen.getByTestId('ledger-view')).toHaveAttribute(
      'data-balance',
      '18000'
    );
    expect(subscribeToMonthlyTransactions).toHaveBeenCalledTimes(1);
    expect(subscribeToLocalCurrencyBalance).toHaveBeenCalledTimes(1);
    expect(unsubscribeTransactions).not.toHaveBeenCalled();
    expect(unsubscribeBalance).not.toHaveBeenCalled();
  });

  it('[LED-001] 자산에 머무는 동안 연간 합계가 갱신되고 연간 카드가 사라지면 구독을 닫는다', async () => {
    const stop = jest.fn();
    subscribeToDateRangeExpenses.mockReturnValue(stop);
    const home = (needsYearlyTotal: boolean) => (
      <LedgerReadModelProvider>
        <ReadModelConsumer testId="ledger" needsYearlyTotal={needsYearlyTotal} />
      </LedgerReadModelProvider>
    );
    const view = render(home(true));
    await waitFor(() => expect(subscribeToDateRangeExpenses).toHaveBeenCalledTimes(1));
    const publish = subscribeToDateRangeExpenses.mock.calls[0][2];
    act(() => publish([{ amount: 1000 }]));
    expect(screen.getByTestId('ledger')).toHaveAttribute('data-year-total', '1000');
    view.rerender(<LedgerReadModelProvider><main>자산</main></LedgerReadModelProvider>);
    act(() => publish([{ amount: 1000 }, { amount: 500 }]));
    view.rerender(home(true));
    expect(screen.getByTestId('ledger')).toHaveAttribute('data-year-total', '1500');
    expect(subscribeToDateRangeExpenses).toHaveBeenCalledTimes(1);
    expect(stop).not.toHaveBeenCalled();
    view.rerender(home(false));
    expect(stop).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('ledger')).toHaveAttribute('data-year-total', '');
  });

  it('[LED-001] 월 원장 대기 중 같은 연간 구독은 유지하고 인증 갱신 때는 새 응답을 기다린다', async () => {
    const stop = jest.fn();
    subscribeToDateRangeExpenses.mockReturnValue(stop);
    subscribeToMonthlyTransactions.mockImplementation(() => jest.fn());
    const home = (month: number) => (
      <LedgerReadModelProvider>
        <ReadModelConsumer testId="ledger" month={month} needsYearlyTotal />
      </LedgerReadModelProvider>
    );
    const view = render(home(7));
    await waitFor(() => expect(subscribeToMonthlyTransactions).toHaveBeenCalledTimes(1));
    expect(subscribeToDateRangeExpenses).not.toHaveBeenCalled();
    act(() => subscribeToMonthlyTransactions.mock.calls[0][2]([]));
    await waitFor(() => expect(subscribeToDateRangeExpenses).toHaveBeenCalledTimes(1));
    const publish = subscribeToDateRangeExpenses.mock.calls[0][2];

    view.rerender(home(10));
    await waitFor(() => expect(subscribeToMonthlyTransactions).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('ledger')).toHaveAttribute('data-loading', 'true');
    expect(stop).not.toHaveBeenCalled();
    act(() => publish([{ amount: 2500 }]));
    expect(screen.getByTestId('ledger')).toHaveAttribute('data-year-total', '2500');
    await act(async () => subscribeToMonthlyTransactions.mock.calls[1][2]([]));
    expect(subscribeToDateRangeExpenses).toHaveBeenCalledTimes(1);

    view.rerender(home(4));
    await waitFor(() => expect(subscribeToMonthlyTransactions).toHaveBeenCalledTimes(3));
    mockRemoteReadEpoch += 1;
    view.rerender(home(4));
    await waitFor(() => expect(subscribeToMonthlyTransactions).toHaveBeenCalledTimes(4));
    expect(stop).toHaveBeenCalledTimes(1);
    expect(subscribeToDateRangeExpenses).toHaveBeenCalledTimes(1);
    act(() => subscribeToMonthlyTransactions.mock.calls[3][2]([]));
    await waitFor(() => expect(subscribeToDateRangeExpenses).toHaveBeenCalledTimes(2));
  });

  it('같은 월의 지출과 수입 전환은 원본 구독을 다시 열지 않고 메모리에서 즉시 파생한다', async () => {
    const unsubscribe = jest.fn();
    subscribeToMonthlyTransactions.mockImplementation(
      (
        _year: number,
        _month: number,
        callback: (items: unknown[]) => void
      ) => {
        callback([
          {
            id: 'expense-1',
            date: '2026-07-26',
            merchant: '가맹점',
            amount: 1_000,
            category: 'etc',
            transactionType: 'expense',
            aggregateVersion: 1,
          },
          {
            id: 'income-1',
            date: '2026-07-25',
            merchant: '급여',
            amount: 3_000_000,
            category: 'income',
            transactionType: 'income',
            aggregateVersion: 1,
          },
        ]);
        return unsubscribe;
      }
    );

    const view = render(
      <LedgerReadModelProvider>
        <ReadModelConsumer testId="ledger-view" />
      </LedgerReadModelProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId('ledger-view')).toHaveAttribute('data-ids', 'expense-1');
      expect(screen.getByTestId('ledger-view')).toHaveAttribute('data-ready', 'true');
    });

    mockPathname = '/income';
    view.rerender(
      <LedgerReadModelProvider>
        <ReadModelConsumer testId="ledger-view" transactionType="income" />
      </LedgerReadModelProvider>
    );

    expect(screen.getByTestId('ledger-view')).toHaveAttribute('data-ids', 'income-1');
    expect(screen.getByTestId('ledger-view')).toHaveAttribute('data-loading', 'false');
    expect(screen.getByTestId('ledger-view')).toHaveAttribute('data-ready', 'true');
    expect(subscribeToMonthlyTransactions).toHaveBeenCalledTimes(1);
    expect(unsubscribe).not.toHaveBeenCalled();
  });

  it('월이 바뀌면 기존 월 구독을 종료하고 새 월 서버 응답을 기다린다', async () => {
    const callbacks: Array<(items: unknown[]) => void> = [];
    const unsubscribes: jest.Mock[] = [];
    subscribeToMonthlyTransactions.mockImplementation(
      (
        _year: number,
        _month: number,
        callback: (items: unknown[]) => void
      ) => {
        callbacks.push(callback);
        const unsubscribe = jest.fn();
        unsubscribes.push(unsubscribe);
        if (callbacks.length === 1) {
          callback([{
            id: 'july-expense',
            date: '2026-07-26',
            merchant: '7월 거래',
            amount: 1_000,
            category: 'etc',
            transactionType: 'expense',
            aggregateVersion: 1,
          }]);
        }
        return unsubscribe;
      }
    );

    const view = render(
      <LedgerReadModelProvider>
        <ReadModelConsumer testId="ledger-view" />
      </LedgerReadModelProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId('ledger-view')).toHaveAttribute('data-ids', 'july-expense');
    });

    view.rerender(
      <LedgerReadModelProvider>
        <ReadModelConsumer testId="ledger-view" month={8} />
      </LedgerReadModelProvider>
    );

    await waitFor(() => {
      expect(subscribeToMonthlyTransactions).toHaveBeenCalledTimes(2);
      expect(unsubscribes[0]).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('ledger-view')).toHaveAttribute('data-loading', 'true');
      expect(screen.getByTestId('ledger-view')).toHaveAttribute('data-count', '0');
    });

    act(() => {
      callbacks[1]([{
        id: 'august-expense',
        date: '2026-08-01',
        merchant: '8월 거래',
        amount: 2_000,
        category: 'etc',
        transactionType: 'expense',
        aggregateVersion: 1,
      }]);
    });

    await waitFor(() => {
      expect(screen.getByTestId('ledger-view')).toHaveAttribute('data-ids', 'august-expense');
      expect(screen.getByTestId('ledger-view')).toHaveAttribute('data-loading', 'false');
      expect(subscribeToLocalCurrencyBalance).toHaveBeenCalledTimes(1);
    });
  });

  it('[LED-001] 탭을 왕복해도 진행 중인 인접 월 조회를 공유하고 인증 갱신 뒤에는 이전 응답을 버린다', async () => {
    const pending: Array<(rows: unknown[]) => void> = [];
    readMonthlyTransactionsForPrefetch.mockImplementation(() =>
      new Promise(resolve => pending.push(resolve)));
    function Home({ type }: { type: 'expense' | 'income' }) {
      const { serverSnapshotReady, prefetchAdjacentPeriods, readRefreshKey } =
        useLedgerReadModel({ year: 2026, month: 7, transactionType: type });
      useEffect(() => {
        if (serverSnapshotReady) return prefetchAdjacentPeriods();
      }, [serverSnapshotReady, prefetchAdjacentPeriods, readRefreshKey]);
      return null;
    }
    const page = (type: 'expense' | 'income') => (
      <LedgerReadModelProvider><Home key={type} type={type} /></LedgerReadModelProvider>
    );
    const view = render(page('expense'));
    await waitFor(() => expect(pending).toHaveLength(2));
    jest.useFakeTimers();
    try {
      view.rerender(page('income'));
      await act(async () => { await jest.advanceTimersByTimeAsync(0); });
    } finally {
      jest.useRealTimers();
    }
    expect(readMonthlyTransactionsForPrefetch.mock.calls).toEqual([[2026, 6], [2026, 8]]);
    mockRemoteReadEpoch += 1;
    view.rerender(page('income'));
    await waitFor(() => expect(pending).toHaveLength(4));
    await act(async () => {
      pending[3]([{ id: 'fresh-august', transactionType: 'income' }]);
      pending[1]([{ id: 'stale-august', transactionType: 'income' }]);
      pending[0]([]);
      pending[2]([]);
    });
    subscribeToMonthlyTransactions.mockImplementation(() => jest.fn());
    view.rerender(
      <LedgerReadModelProvider>
        <ReadModelConsumer testId="ledger" transactionType="income" month={8} />
      </LedgerReadModelProvider>
    );
    expect(screen.getByTestId('ledger')).toHaveAttribute('data-ids', 'fresh-august');
  });

  it('인접 월은 일회성 조회해 즉시 표시하고 이동 뒤 바깥쪽 한 달만 보충한다', async () => {
    const callbacks: Array<(items: unknown[]) => void> = [];
    const unsubscribes: jest.Mock[] = [];
    subscribeToMonthlyTransactions.mockImplementation(
      (
        _year: number,
        _month: number,
        callback: (items: unknown[]) => void
      ) => {
        callbacks.push(callback);
        const unsubscribe = jest.fn();
        unsubscribes.push(unsubscribe);
        if (callbacks.length === 1) {
          callback([{
            id: 'july-live',
            date: '2026-07-26',
            merchant: '7월 실시간 거래',
            amount: 1_000,
            category: 'etc',
            transactionType: 'expense',
            aggregateVersion: 1,
          }]);
        }
        return unsubscribe;
      }
    );
    readMonthlyTransactionsForPrefetch.mockImplementation(
      async (_year: number, month: number) => [{
        id: `${month}-prefetched`,
        date: `2026-${String(month).padStart(2, '0')}-01`,
        merchant: `${month}월 사전 조회`,
        amount: month * 1_000,
        category: 'etc',
        transactionType: 'expense',
        aggregateVersion: 1,
      }]
    );

    const view = render(
      <LedgerReadModelProvider>
        <ReadModelConsumer testId="ledger-view" />
      </LedgerReadModelProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId('ledger-view')).toHaveAttribute(
        'data-ids',
        'july-live'
      );
    });

    fireEvent.click(screen.getByTestId('ledger-view-prefetch'));

    await waitFor(() => {
      expect(readMonthlyTransactionsForPrefetch.mock.calls).toEqual([
        [2026, 6],
        [2026, 8],
      ]);
    });

    view.rerender(
      <LedgerReadModelProvider>
        <ReadModelConsumer testId="ledger-view" month={8} />
      </LedgerReadModelProvider>
    );

    await waitFor(() => {
      expect(subscribeToMonthlyTransactions).toHaveBeenCalledTimes(2);
      expect(unsubscribes[0]).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('ledger-view')).toHaveAttribute(
        'data-ids',
        '8-prefetched'
      );
      expect(screen.getByTestId('ledger-view')).toHaveAttribute(
        'data-loading',
        'false'
      );
    });

    fireEvent.click(screen.getByTestId('ledger-view-prefetch'));

    await waitFor(() => {
      expect(readMonthlyTransactionsForPrefetch.mock.calls).toEqual([
        [2026, 6],
        [2026, 8],
        [2026, 9],
      ]);
    });

    act(() => {
      callbacks[1]([{
        id: 'august-live',
        date: '2026-08-02',
        merchant: '8월 최신 거래',
        amount: 8_500,
        category: 'etc',
        transactionType: 'expense',
        aggregateVersion: 1,
      }]);
    });

    expect(screen.getByTestId('ledger-view')).toHaveAttribute(
      'data-ids',
      'august-live'
    );

    view.rerender(
      <LedgerReadModelProvider>
        <ReadModelConsumer testId="ledger-view" month={7} />
      </LedgerReadModelProvider>
    );

    await waitFor(() => {
      expect(subscribeToMonthlyTransactions).toHaveBeenCalledTimes(3);
      expect(unsubscribes[1]).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('ledger-view')).toHaveAttribute(
        'data-ids',
        'july-live'
      );
      expect(screen.getByTestId('ledger-view')).toHaveAttribute(
        'data-loading',
        'false'
      );
    });
  });

  it('원격 읽기 재연결 중에도 기존 원장을 유지하고 새 서버 응답에서 교체한다', async () => {
    const callbacks: Array<(items: unknown[]) => void> = [];
    const unsubscribes: jest.Mock[] = [];
    subscribeToMonthlyTransactions.mockImplementation(
      (
        _year: number,
        _month: number,
        callback: (items: unknown[]) => void
      ) => {
        callbacks.push(callback);
        const unsubscribe = jest.fn();
        unsubscribes.push(unsubscribe);
        if (callbacks.length === 1) {
          callback([{
            id: 'expense-1',
            date: '2026-07-27',
            merchant: '기존 가맹점',
            amount: 1_000,
            category: 'etc',
            transactionType: 'expense',
            aggregateVersion: 1,
          }]);
        }
        return unsubscribe;
      }
    );

    const view = (
      <LedgerReadModelProvider>
        <ReadModelConsumer testId="ledger-view" />
      </LedgerReadModelProvider>
    );
    render(view);

    await waitFor(() => {
      expect(screen.getByTestId('ledger-view')).toHaveAttribute('data-count', '1');
      expect(screen.getByTestId('ledger-view')).toHaveAttribute('data-loading', 'false');
    });

    act(() => {
      window.dispatchEvent(new Event('household-account:android-resume'));
    });

    await waitFor(() => {
      expect(subscribeToMonthlyTransactions).toHaveBeenCalledTimes(2);
      expect(subscribeToLocalCurrencyBalance).toHaveBeenCalledTimes(2);
      expect(unsubscribes[0]).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByTestId('ledger-view')).toHaveAttribute('data-count', '1');
    expect(screen.getByTestId('ledger-view')).toHaveAttribute('data-loading', 'false');
    expect(screen.getByTestId('ledger-view')).toHaveAttribute('data-balance', '20000');
    expect(screen.getByTestId('ledger-view')).toHaveAttribute('data-refresh-key', '0:1');

    act(() => {
      callbacks[1]([
        {
          id: 'expense-1',
          date: '2026-07-27',
          merchant: '기존 가맹점',
          amount: 1_000,
          category: 'etc',
          transactionType: 'expense',
          aggregateVersion: 1,
        },
        {
          id: 'expense-2',
          date: '2026-07-27',
          merchant: '메가MGC커피',
          amount: 2_600,
          category: 'etc',
          transactionType: 'expense',
          aggregateVersion: 1,
        },
      ]);
    });

    await waitFor(() => {
      expect(screen.getByTestId('ledger-view')).toHaveAttribute('data-count', '2');
      expect(screen.getByTestId('ledger-view')).toHaveAttribute('data-loading', 'false');
    });
  });

  it('LED-001/BAL-004 같은 가구 permission-denied 후 인증 epoch 재연결은 기존 값과 한 쌍의 구독을 유지한다', async () => {
    const monthly: Array<{ next: (rows: unknown[]) => void; error: (error: unknown) => void; stop: jest.Mock }> = [];
    const currency: Array<{ next: (value: unknown) => void; error: (error: unknown) => void; stop: jest.Mock }> = [];
    subscribeToMonthlyTransactions.mockImplementation((_year, _month, next, options) => {
      const entry = { next, error: options.onError, stop: jest.fn() };
      monthly.push(entry);
      return entry.stop;
    });
    subscribeToLocalCurrencyBalance.mockImplementation((next, options) => {
      const entry = { next, error: options.onError, stop: jest.fn() };
      currency.push(entry);
      return entry.stop;
    });
    const view = render(<LedgerReadModelProvider><ReadModelConsumer testId="ledger-view" /></LedgerReadModelProvider>);
    await waitFor(() => expect(monthly).toHaveLength(1));
    await waitFor(() => expect(currency).toHaveLength(1));
    const original = { id: 'original', date: '2026-07-27', merchant: '가게', amount: 1_000, category: 'food', transactionType: 'expense', aggregateVersion: 1 };
    act(() => {
      monthly[0].next([original]);
      currency[0].next({ balance: 20_000, currencyType: 'gyeonggi' });
    });
    act(() => {
      monthly[0].error({ code: 'permission-denied' });
      currency[0].error({ code: 'permission-denied' });
    });
    expect(screen.getByTestId('ledger-view')).toHaveAttribute('data-ids', 'original');
    expect(screen.getByTestId('ledger-view')).toHaveAttribute('data-balance', '20000');
    expect(screen.getByTestId('ledger-view')).toHaveAttribute('data-error', 'true');
    expect(screen.getByTestId('ledger-view')).toHaveAttribute('data-currency-ready', 'false');
    mockRemoteReadEpoch = 1;
    view.rerender(<LedgerReadModelProvider><ReadModelConsumer testId="ledger-view" /></LedgerReadModelProvider>);
    await waitFor(() => expect(monthly).toHaveLength(2));
    await waitFor(() => expect(currency).toHaveLength(2));
    expect(monthly[0].stop).toHaveBeenCalledTimes(1);
    expect(currency[0].stop).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('ledger-view')).toHaveAttribute('data-ids', 'original');
    expect(screen.getByTestId('ledger-view')).toHaveAttribute('data-balance', '20000');
    act(() => {
      monthly[1].next([{ ...original, id: 'recovered' }]);
      currency[1].next({ balance: 30_000, currencyType: 'gyeonggi' });
      monthly[0].next([]);
      currency[0].next(null);
    });
    expect(screen.getByTestId('ledger-view')).toHaveAttribute('data-ids', 'recovered');
    expect(screen.getByTestId('ledger-view')).toHaveAttribute('data-balance', '30000');
    expect(screen.getByTestId('ledger-view')).toHaveAttribute('data-error', 'false');
    expect(screen.getByTestId('ledger-view')).toHaveAttribute('data-currency-ready', 'true');
  });

  it.each(['첫 구독', '재구독'])('같은 범위 %s 실패 시 기존 원장을 유지하면서 저하 상태를 노출한다', async mode => {
    const callbacks: Array<(items: unknown[]) => void> = [];
    const errors: Array<(error: unknown) => void> = [];
    subscribeToMonthlyTransactions.mockImplementation(
      (
        _year: number,
        _month: number,
        callback: (items: unknown[]) => void,
        options: { onError?: (error: unknown) => void }
      ) => {
        callbacks.push(callback);
        errors.push(options.onError ?? (() => undefined));
        if (callbacks.length === 1) {
          callback([{
            id: 'expense-1',
            date: '2026-07-27',
            merchant: '기존 가맹점',
            amount: 1_000,
            category: 'etc',
            transactionType: 'expense',
            aggregateVersion: 1,
          }]);
        }
        return jest.fn();
      }
    );

    render(
      <LedgerReadModelProvider>
        <ReadModelConsumer testId="ledger-view" />
      </LedgerReadModelProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId('ledger-view')).toHaveAttribute('data-count', '1');
      expect(screen.getByTestId('ledger-view')).toHaveAttribute('data-loading', 'false');
    });

    if (mode === '재구독') {
      act(() => {
        window.dispatchEvent(new Event('household-account:android-resume'));
      });
      await waitFor(() => expect(errors).toHaveLength(2));
    }
    const index = mode === '재구독' ? 1 : 0;

    act(() => {
      errors[index](new Error('listen failed'));
    });

    expect(screen.getByTestId('ledger-view')).toHaveAttribute('data-count', '1');
    expect(screen.getByTestId('ledger-view')).toHaveAttribute('data-ready', 'true');
    expect(screen.getByTestId('ledger-view')).toHaveAttribute('data-loading', 'false');
    expect(screen.getByTestId('ledger-view')).toHaveAttribute('data-error', 'true');

    act(() => {
      callbacks[index]([
        {
          id: 'expense-1',
          date: '2026-07-27',
          merchant: '기존 가맹점',
          amount: 1_000,
          category: 'etc',
          transactionType: 'expense',
          aggregateVersion: 1,
        },
        {
          id: 'expense-2',
          date: '2026-07-27',
          merchant: '메가MGC커피',
          amount: 2_600,
          category: 'etc',
          transactionType: 'expense',
          aggregateVersion: 1,
        },
      ]);
    });

    await waitFor(() => {
      expect(screen.getByTestId('ledger-view')).toHaveAttribute('data-count', '2');
      expect(screen.getByTestId('ledger-view')).toHaveAttribute('data-error', 'false');
    });
  });
});
