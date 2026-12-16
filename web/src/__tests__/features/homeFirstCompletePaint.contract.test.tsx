import { act, render, screen } from '@testing-library/react';
import { useState } from 'react';
import type { HomeSummaryConfig } from '@/types/household';

const markWebFirstLedgerPaint = jest.fn();
const markWebFirstHomeCompletePaint = jest.fn();
const prefetchAdjacentPeriods = jest.fn(() => jest.fn());
type PrefetchOptions = { fallbackMs?: number; idleTimeoutMs?: number };
const scheduleHomePrefetch = jest.fn((_task: () => void, _options?: PrefetchOptions) => jest.fn());

let categoryRead = {
  isLoading: true,
  serverSnapshotReady: false,
  readError: null as unknown,
};
let ledgerRead = {
  expenses: [],
  isLoading: true,
  serverSnapshotReady: false,
  readError: null as unknown,
  localCurrencyBalance: null,
  localCurrencySettled: false,
  localCurrencyReady: false,
  readRefreshKey: 'read-1',
  prefetchAdjacentPeriods,
};
let householdKey = 'household-1';
let householdLoading = false;
let sessionVerified = true;
let preferencesRead = {
  configuration: { leftCard: 'monthlySpent', rightCard: 'monthlyRemainingBudget' } as HomeSummaryConfig,
  ready: true, error: false,
};
let yearRead = { expenses: [], total: null as number | null, error: false };
jest.mock('@/features/home-preferences/homePreferences', () => ({ useHomePreferences: () => preferencesRead }));

jest.mock('next/navigation', () => ({
  usePathname: () => '/',
  useRouter: () => ({ replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

jest.mock('@/contexts/HouseholdContext', () => ({
  useHousehold: () => ({
    household: {
      id: 'household-1',
      name: '테스트네',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      members: [],
      homeSummaryConfig: {
        leftCard: 'monthlySpent',
        rightCard: 'monthlyRemainingBudget',
      },
    },
    householdKey,
    isLoading: householdLoading,
    isAuthenticated: true,
    isSessionVerified: sessionVerified,
  }),
}));

jest.mock('@/contexts/CategoryContext', () => ({
  useCategoryContext: () => categoryRead,
}));

jest.mock('@/contexts/LedgerReadModelContext', () => ({
  useLedgerReadModel: () => {
    const [displayedHousehold, setDisplayedHousehold] = useState<string | null>(null);
    return { ...ledgerRead, yearSummary: yearRead, displayedHousehold, setDisplayedHousehold };
  },
}));

jest.mock('@/platform/performance/webStartupPerformance', () => ({
  markWebLedgerCacheResult: jest.fn(),
  markWebHomeReadiness: jest.fn(),
  markWebFirstLedgerPaint: () => markWebFirstLedgerPaint(),
  markWebFirstHomeCompletePaint: () => markWebFirstHomeCompletePaint(),
  scheduleAfterWebFirstHomeCompletePaint: (task: () => void, options?: PrefetchOptions) => scheduleHomePrefetch(task, options),
}));

jest.mock('@/components/Calendar', () => ({
  __esModule: true,
  default: () => <div data-testid="home-calendar" />,
}));
jest.mock('@/components/CategorySummary', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('@/components/BalanceCards', () => ({
  __esModule: true,
  default: () => <div data-testid="home-cards" />,
}));
jest.mock('@/components/expense/ExpenseDetail', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('@/components/CategoryDetailModal', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('@/components/LocalCurrencyModal', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('@/components/expense/AddExpenseModal', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('@/components/expense/IncomeSummaryModal', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('@/components/search/SearchModal', () => ({
  __esModule: true,
  default: () => null,
}));

import LedgerPage from '@/components/home/LedgerPage';
import HouseholdGuard from '@/components/HouseholdGuard';
import { StartupDisplayProvider } from '@/contexts/StartupDisplayContext';
import { StartupHandoff } from '@/contexts/StartupHandoff';
import { Platform } from '@/lib/utils/platform';

describe('first home complete paint contract', () => {
  let frameCallbacks: FrameRequestCallback[];

  beforeEach(() => {
    jest.clearAllMocks();
    categoryRead = {
      isLoading: true,
      serverSnapshotReady: false,
      readError: null,
    };
    ledgerRead = {
      expenses: [],
      isLoading: true,
      serverSnapshotReady: false,
      readError: null,
      localCurrencyBalance: null,
      localCurrencySettled: false,
      localCurrencyReady: false,
      readRefreshKey: 'read-1',
      prefetchAdjacentPeriods,
    };
    householdKey = 'household-1';
    householdLoading = false;
    sessionVerified = true;
    preferencesRead = { configuration: { leftCard: 'monthlySpent', rightCard: 'monthlyRemainingBudget' }, ready: true, error: false };
    yearRead = { expenses: [], total: null, error: false };
    frameCallbacks = [];
    jest.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      frameCallbacks.push(callback);
      return frameCallbacks.length;
    });
    jest.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  function flushFrame() {
    const callbacks = frameCallbacks;
    frameCallbacks = [];
    act(() => callbacks.forEach((callback) => callback(0)));
  }

  function schedulesFor(option: keyof PrefetchOptions, value: number) {
    return scheduleHomePrefetch.mock.calls.flatMap(([task, options], index) => (
      options?.[option] === value
        ? [{ task, options, cancel: scheduleHomePrefetch.mock.results[index].value }]
        : []
    ));
  }

  it('[T-ANDROID-STARTUP-001][AND-014/ADM-005] 월 원장·카테고리·지역화폐가 모두 성공하고 실제 두 frame이 지난 뒤 한 번 완료한다', () => {
    const view = render(<LedgerPage transactionType="expense" />);
    expect(markWebFirstHomeCompletePaint).not.toHaveBeenCalled();

    ledgerRead = {
      ...ledgerRead,
      isLoading: false,
      serverSnapshotReady: true,
      localCurrencySettled: true,
    };
    view.rerender(<LedgerPage transactionType="expense" />);
    flushFrame();
    flushFrame();
    expect(markWebFirstHomeCompletePaint).not.toHaveBeenCalled();

    categoryRead = {
      isLoading: false,
      serverSnapshotReady: true,
      readError: null,
    };
    ledgerRead = {
      ...ledgerRead,
      localCurrencyReady: true,
    };
    view.rerender(<LedgerPage transactionType="expense" />);

    flushFrame();
    expect(markWebFirstHomeCompletePaint).not.toHaveBeenCalled();
    flushFrame();
    expect(markWebFirstHomeCompletePaint).toHaveBeenCalledTimes(1);
  });

  it('먼저 도착한 월 원장만으로 인접 월을 조회하지 않고 전체 paint 예약을 기다린다', () => {
    ledgerRead = { ...ledgerRead, isLoading: false, serverSnapshotReady: true, localCurrencySettled: true };
    categoryRead = { isLoading: false, serverSnapshotReady: true, readError: null };
    const view = render(<LedgerPage transactionType="expense" />);
    flushFrame();
    flushFrame();
    expect(markWebFirstLedgerPaint).not.toHaveBeenCalled();
    expect(markWebFirstHomeCompletePaint).not.toHaveBeenCalled();
    expect(prefetchAdjacentPeriods).not.toHaveBeenCalled();
    expect(scheduleHomePrefetch).toHaveBeenCalledWith(expect.any(Function), { fallbackMs: 15_000 });
    const adjacentSchedules = schedulesFor('fallbackMs', 15_000);
    expect(adjacentSchedules).toHaveLength(1);
    act(() => adjacentSchedules[0].task());
    expect(prefetchAdjacentPeriods).toHaveBeenCalledTimes(1);
    const cancelPrefetch = prefetchAdjacentPeriods.mock.results[0].value;
    view.unmount();
    expect(cancelPrefetch).toHaveBeenCalledTimes(1);
    expect(adjacentSchedules[0].cancel).toHaveBeenCalledTimes(1);
  });

  it('읽기 세대가 바뀌거나 화면을 떠나면 아직 시작하지 않은 사전 조회 예약을 취소한다', () => {
    ledgerRead = { ...ledgerRead, isLoading: false, serverSnapshotReady: true, localCurrencySettled: true };
    categoryRead = { isLoading: false, serverSnapshotReady: true, readError: null };
    const view = render(<LedgerPage transactionType="expense" />);
    const firstAdjacentSchedules = schedulesFor('fallbackMs', 15_000);
    const detailSchedules = schedulesFor('idleTimeoutMs', 1_000);
    expect(firstAdjacentSchedules).toHaveLength(1);
    expect(detailSchedules).toHaveLength(1);
    expect(detailSchedules[0].options).toEqual({ idleTimeoutMs: 1_000 });
    expect(scheduleHomePrefetch).toHaveBeenCalledTimes(2);
    const cancelFirst = firstAdjacentSchedules[0].cancel;
    ledgerRead = { ...ledgerRead, readRefreshKey: 'read-2' };
    view.rerender(<LedgerPage transactionType="expense" />);
    expect(cancelFirst).toHaveBeenCalledTimes(1);
    expect(detailSchedules[0].cancel).not.toHaveBeenCalled();
    expect(schedulesFor('idleTimeoutMs', 1_000)).toHaveLength(1);
    const adjacentSchedules = schedulesFor('fallbackMs', 15_000);
    expect(adjacentSchedules).toHaveLength(2);
    expect(scheduleHomePrefetch).toHaveBeenCalledTimes(3);
    view.unmount();
    expect(adjacentSchedules[1].cancel).toHaveBeenCalledTimes(1);
    expect(detailSchedules[0].cancel).toHaveBeenCalledTimes(1);
    expect(prefetchAdjacentPeriods).not.toHaveBeenCalled();
  });

  function prepareHome() {
    ledgerRead = { ...ledgerRead, isLoading: false, serverSnapshotReady: true, localCurrencySettled: true, localCurrencyReady: true };
    categoryRead = { isLoading: false, serverSnapshotReady: true, readError: null };
    preferencesRead.ready = true;
    yearRead.total = 0;
  }

  function startupHome() {
    return <StartupDisplayProvider><HouseholdGuard><LedgerPage transactionType="expense" /></HouseholdGuard></StartupDisplayProvider>;
  }

  it('[LED-001] 자산으로 먼저 시작해도 첫 지출의 연간 합계는 기다리고, 실패하면 시작 그림 없이 재시도한다', () => {
    const view = render(<StartupHandoff><main>자산</main></StartupHandoff>);
    flushFrame();
    prepareHome();
    preferencesRead.configuration.leftCard = 'yearlySpent';
    yearRead.total = null;
    const home = () => <StartupHandoff><LedgerPage transactionType="expense" /></StartupHandoff>;
    view.rerender(home());
    expect(screen.queryByTestId('home-calendar')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).not.toHaveAttribute('data-startup-screen');
    yearRead.error = true;
    view.rerender(home());
    expect(screen.getByRole('button', { name: '다시 시도' })).toBeVisible();
  });

  it('[T-LED-001] 인증과 데이터가 빨리 끝나도 처음 3초는 같은 시작 화면을 유지한 뒤 홈을 계측한다', () => {
    jest.useFakeTimers({ doNotFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    householdLoading = true;
    const view = render(startupHome());
    act(() => jest.advanceTimersByTime(500));
    householdLoading = false;
    view.rerender(startupHome());
    const homeImages = () => Array.from(document.querySelectorAll('link[rel="preload"][as="image"][href^="/winter/"]'),
      link => link.getAttribute('href'));
    expect(homeImages()).toEqual([]);
    act(() => jest.advanceTimersByTime(300));
    prepareHome();
    view.rerender(startupHome());
    expect(homeImages()).toEqual(expect.arrayContaining(['/winter/receipt-bear.webp', '/winter/calendar-bow.svg', '/winter/lamp.webp']));
    flushFrame(); flushFrame();
    expect(screen.getByRole('status')).toHaveTextContent('로딩중...');
    expect(screen.queryByTestId('home-calendar')).not.toBeInTheDocument();
    expect(markWebFirstHomeCompletePaint).not.toHaveBeenCalled();
    act(() => jest.advanceTimersByTime(2_199));
    expect(screen.queryByTestId('home-calendar')).not.toBeInTheDocument();
    act(() => jest.advanceTimersByTime(1));
    expect(screen.getByTestId('home-calendar')).toBeVisible();
    expect(screen.getByRole('img', { name: '자산으로 이동' })).toHaveAttribute('src', '/winter/receipt-bear.webp');
    expect(homeImages()).toEqual([]);
    flushFrame(); flushFrame();
    expect(markWebFirstHomeCompletePaint).toHaveBeenCalledTimes(1);
    view.rerender(startupHome());
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it.each([
    { mountMs: 2_000, dataMs: 2_500, visibleMs: 3_000 },
    { mountMs: 1_969, dataMs: 4_270, visibleMs: 4_270 },
    { mountMs: 3_500, dataMs: 3_500, visibleMs: 3_500 },
  ])('[T-LED-001] iPhone 홈 화면 앱은 문서 시작 후 $mountMs ms에 실행되고 데이터가 $dataMs ms에 오면 $visibleMs ms에 홈을 연다', ({ mountMs, dataMs, visibleMs }) => {
    jest.useFakeTimers({ doNotFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    jest.spyOn(Platform, 'isIOSPWA').mockReturnValue(true);
    jest.advanceTimersByTime(mountMs);
    if (dataMs === mountMs) prepareHome();
    const view = render(startupHome());
    if (dataMs > mountMs) {
      act(() => jest.advanceTimersByTime(dataMs - mountMs));
      expect(screen.queryByTestId('home-calendar')).not.toBeInTheDocument();
      prepareHome();
      view.rerender(startupHome());
    }
    if (visibleMs > dataMs) {
      act(() => jest.advanceTimersByTime(visibleMs - dataMs - 1));
      expect(screen.queryByTestId('home-calendar')).not.toBeInTheDocument();
      act(() => jest.advanceTimersByTime(1));
    }
    expect(screen.getByTestId('home-calendar')).toBeVisible();
    flushFrame(); flushFrame();
    expect(markWebFirstHomeCompletePaint).toHaveBeenCalledTimes(1);
  });

  it('[T-LED-001] 최소시간보다 느린 데이터는 도착 즉시 표시하고 대기를 다시 시작하지 않는다', () => {
    jest.useFakeTimers({ doNotFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    const view = render(startupHome());
    act(() => jest.advanceTimersByTime(3_500));
    expect(screen.getByRole('status')).toHaveTextContent('로딩중...');
    prepareHome();
    view.rerender(startupHome());
    expect(screen.getByTestId('home-calendar')).toBeVisible();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('[T-LED-001] 최소 표시시간이 남아도 조회 실패와 재시도는 즉시 표시한다', () => {
    jest.useFakeTimers({ doNotFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    ledgerRead.readError = new Error('offline');
    render(startupHome());
    expect(screen.getByRole('alert')).toHaveTextContent('가계부를 불러오지 못했습니다.');
    expect(screen.getByRole('button', { name: '다시 시도' })).toBeVisible();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    flushFrame(); flushFrame();
    expect(markWebFirstHomeCompletePaint).not.toHaveBeenCalled();
  });

  it.each(['ledger', 'categories', 'currency', 'preferences', 'year'])(
    '[LED-001][HOME-003] %s가 마지막으로 도착할 때까지 첫 카드와 달력을 함께 숨긴다', source => {
      prepareHome();
      if (source === 'ledger') ledgerRead = { ...ledgerRead, serverSnapshotReady: false, isLoading: true };
      if (source === 'categories') categoryRead = { ...categoryRead, serverSnapshotReady: false, isLoading: true };
      if (source === 'currency') ledgerRead = { ...ledgerRead, localCurrencySettled: false, localCurrencyReady: false };
      if (source === 'preferences') preferencesRead.ready = false;
      if (source === 'year') {
        preferencesRead.configuration.leftCard = 'yearlySpent';
        yearRead.total = null;
      }
      const view = render(<LedgerPage transactionType="expense" />);
      flushFrame(); flushFrame();
      expect(screen.queryByTestId('home-cards')).not.toBeInTheDocument();
      expect(screen.queryByTestId('home-calendar')).not.toBeInTheDocument();
      expect(screen.getByRole('status')).toHaveAttribute('aria-busy', 'true');
      expect(screen.getByRole('status')).toHaveTextContent('로딩중...');
      expect(markWebFirstLedgerPaint).not.toHaveBeenCalled();
      expect(markWebFirstHomeCompletePaint).not.toHaveBeenCalled();
      prepareHome();
      view.rerender(<LedgerPage transactionType="expense" />);
      expect(screen.getByTestId('home-cards')).toBeVisible();
      expect(screen.getByTestId('home-calendar')).toBeVisible();
      expect(screen.queryByRole('status')).not.toBeInTheDocument();
      flushFrame(); flushFrame();
      expect(markWebFirstLedgerPaint).toHaveBeenCalledTimes(1);
      expect(markWebFirstHomeCompletePaint).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['ledger', 'categories', 'currency', 'preferences', 'year'])(
    '[LED-001] 첫 %s 조회 실패는 로딩을 끝내고 재시도를 제공한다', source => {
      prepareHome();
      if (source === 'ledger') ledgerRead = { ...ledgerRead, serverSnapshotReady: false, readError: new Error('offline') };
      if (source === 'categories') categoryRead = { ...categoryRead, serverSnapshotReady: false, readError: new Error('offline') };
      if (source === 'currency') ledgerRead = { ...ledgerRead, localCurrencyReady: false };
      if (source === 'preferences') preferencesRead = { ...preferencesRead, ready: false, error: true };
      if (source === 'year') {
        preferencesRead.configuration.leftCard = 'yearlySpent';
        yearRead = { expenses: [], total: null, error: true };
      }
      render(<LedgerPage transactionType="expense" />);
      expect(screen.getByRole('alert')).toHaveTextContent('가계부를 불러오지 못했습니다.');
      expect(screen.getByRole('button', { name: '다시 시도' })).toBeVisible();
      expect(screen.queryByRole('status')).not.toBeInTheDocument();
      expect(screen.queryByTestId('home-calendar')).not.toBeInTheDocument();
      flushFrame(); flushFrame();
      expect(markWebFirstHomeCompletePaint).not.toHaveBeenCalled();
    },
  );

  it('[T-LED-001] 일부 응답에도 전체 대기 20초를 연장하지 않고 오류 뒤 늦은 정상 응답으로 복구한다', () => {
    jest.useFakeTimers({ doNotFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    const view = render(<LedgerPage transactionType="expense" />);
    act(() => jest.advanceTimersByTime(10000));
    categoryRead = { isLoading: false, serverSnapshotReady: true, readError: null };
    view.rerender(<LedgerPage transactionType="expense" />);
    act(() => jest.advanceTimersByTime(9999));
    expect(screen.getByRole('status')).toHaveTextContent('로딩중...');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    act(() => jest.advanceTimersByTime(1));
    expect(screen.getByRole('alert')).toHaveTextContent('가계부를 불러오지 못했습니다.');
    expect(screen.getByRole('button', { name: '다시 시도' })).toBeVisible();
    expect(screen.queryByTestId('home-calendar')).not.toBeInTheDocument();
    flushFrame(); flushFrame();
    expect(markWebFirstHomeCompletePaint).not.toHaveBeenCalled();
    prepareHome();
    view.rerender(<LedgerPage transactionType="expense" />);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByTestId('home-calendar')).toBeVisible();
    flushFrame(); flushFrame();
    expect(markWebFirstHomeCompletePaint).toHaveBeenCalledTimes(1);
  });

  it('[T-LED-001] 가구 전환은 새 대기를 시작하고 해제하면 타이머를 취소한다', () => {
    jest.useFakeTimers({ doNotFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    const view = render(<LedgerPage transactionType="expense" />);
    act(() => jest.advanceTimersByTime(20000));
    expect(screen.getByRole('alert')).toBeVisible();
    householdKey = 'household-2';
    view.rerender(<LedgerPage transactionType="expense" />);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    act(() => jest.advanceTimersByTime(19999));
    expect(screen.getByRole('status')).toHaveTextContent('로딩중...');
    act(() => jest.advanceTimersByTime(1));
    expect(screen.getByRole('alert')).toBeVisible();
    householdKey = 'household-3';
    view.rerender(<LedgerPage transactionType="expense" />);
    expect(jest.getTimerCount()).toBe(1);
    view.unmount();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('[T-LED-001] 인증 대기에는 데이터 제한을 적용하지 않고 인증 해제는 진행 중 대기를 취소한다', () => {
    jest.useFakeTimers({ doNotFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    sessionVerified = false;
    const view = render(<LedgerPage transactionType="expense" />);
    act(() => jest.advanceTimersByTime(30000));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    sessionVerified = true;
    view.rerender(<LedgerPage transactionType="expense" />);
    act(() => jest.advanceTimersByTime(10000));
    sessionVerified = false;
    view.rerender(<LedgerPage transactionType="expense" />);
    act(() => jest.advanceTimersByTime(30000));
    expect(screen.getByRole('status')).toHaveTextContent('로딩중...');
    expect(jest.getTimerCount()).toBe(0);
    sessionVerified = true;
    view.rerender(<LedgerPage transactionType="expense" />);
    act(() => jest.advanceTimersByTime(19999));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    act(() => jest.advanceTimersByTime(1));
    expect(screen.getByRole('alert')).toBeVisible();
  });

  it('[T-LED-001] 첫 준비 후 같은 가구의 갱신에는 전체 대기 제한을 적용하지 않는다', () => {
    jest.useFakeTimers({ doNotFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    const view = render(<LedgerPage transactionType="expense" />);
    act(() => jest.advanceTimersByTime(19999));
    prepareHome();
    view.rerender(<LedgerPage transactionType="expense" />);
    const calendar = screen.getByTestId('home-calendar');
    ledgerRead = { ...ledgerRead, serverSnapshotReady: false, isLoading: true };
    view.rerender(<LedgerPage transactionType="expense" />);
    act(() => jest.advanceTimersByTime(30000));
    expect(screen.getByTestId('home-calendar')).toBe(calendar);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('[LED-001] 인증 확인에서 홈 데이터 대기로 넘어가도 같은 로딩 화면을 유지한다', () => {
    householdLoading = true;
    const content = <HouseholdGuard><LedgerPage transactionType="expense" /></HouseholdGuard>;
    const view = render(content);
    const loadingMarkup = screen.getByRole('status').outerHTML;
    expect(screen.getByRole('status')).toHaveTextContent('로딩중...');
    expect(screen.getByRole('status').querySelector('img')).toHaveAttribute('alt', '');
    expect(screen.getByText('로딩중...')).toHaveClass('sr-only');
    householdLoading = false;
    view.rerender(<HouseholdGuard><LedgerPage transactionType="expense" /></HouseholdGuard>);
    expect(screen.getByRole('status').outerHTML).toBe(loadingMarkup);
    expect(screen.queryByTestId('home-calendar')).not.toBeInTheDocument();
    prepareHome();
    view.rerender(<HouseholdGuard><LedgerPage transactionType="expense" /></HouseholdGuard>);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByTestId('home-calendar')).toBeVisible();
    expect(screen.getByTestId('home-cards')).toBeVisible();
  });

  it('[LED-001] 표시한 가구의 재조회·실패에는 화면을 유지하고 가구 전환에는 다시 기다린다', () => {
    prepareHome();
    const view = render(<LedgerPage transactionType="expense" />);
    const cards = screen.getByTestId('home-cards');
    categoryRead = { ...categoryRead, serverSnapshotReady: false };
    ledgerRead = { ...ledgerRead, localCurrencyReady: false, localCurrencySettled: false };
    view.rerender(<LedgerPage transactionType="expense" />);
    expect(screen.getByTestId('home-cards')).toBe(cards);
    ledgerRead = { ...ledgerRead, localCurrencySettled: true };
    view.rerender(<LedgerPage transactionType="expense" />);
    expect(screen.getByTestId('home-cards')).toBe(cards);
    householdKey = 'household-2';
    view.rerender(<LedgerPage transactionType="expense" />);
    expect(screen.queryByTestId('home-cards')).not.toBeInTheDocument();
    householdKey = 'household-1';
    view.rerender(<LedgerPage transactionType="expense" />);
    expect(screen.queryByTestId('home-cards')).not.toBeInTheDocument();
  });
});
