import { act, render, renderHook, screen } from '@testing-library/react';
import { useHomePreferences } from '@/features/home-preferences/homePreferences';
import { subscribeToHomePreferencesDocument } from '@/platform/read-model/homePreferencesReadModel';
import { clearClientSessionScope, setClientSessionScope } from '@/composition/clientSessionScope';
import { DEFAULT_HOME_SUMMARY_CONFIG, type HomeSummaryConfig } from '@/types/household';

const mockListen = jest.fn();
const mockBalance = jest.fn();
let mockHousehold: { householdKey: string; remoteReadEpoch: number; household: {
  homeSummaryConfig: HomeSummaryConfig; homeSummaryConfigVersion: number;
} };
jest.mock('@/contexts/HouseholdContext', () => ({ useHousehold: () => mockHousehold }));
jest.mock('@/platform/read-model/firestoreReadModel', () => ({
  db: {}, doc: (...parts: unknown[]) => parts,
  onDocumentSnapshot: (...args: unknown[]) => mockListen(...args),
  subscribeAndroidBalance: (...args: unknown[]) => mockBalance(...args),
}));
jest.mock('@/platform/read-model/initialHomeRead', () => ({
  subscribeWithInitialHomeRead: ({ listen }: { listen(): () => void }) => listen(),
}));
jest.mock('@/platform/performance/clientStartupDiagnostics', () => ({ recordClientStartupTiming: jest.fn() }));

function Probe() {
  const preference = useHomePreferences();
  return <output data-testid="cards" data-version={preference.version} data-error={String(preference.error)} data-ready={String(preference.ready)}>
    {preference.configuration.leftCard}/{preference.configuration.rightCard}
  </output>;
}
function next(index: number, data?: Record<string, unknown>, fromCache = false) {
  const callback = mockListen.mock.calls[index]?.[2];
  expect(callback).toEqual(expect.any(Function));
  act(() => callback({ metadata: { fromCache }, data: () => data }));
}
beforeEach(() => {
  mockListen.mockReset().mockReturnValue(jest.fn());
  mockBalance.mockReset().mockReturnValue(jest.fn());
  mockHousehold = { householdKey: 'house-a', remoteReadEpoch: 0,
    household: { homeSummaryConfig: DEFAULT_HOME_SUMMARY_CONFIG, homeSummaryConfigVersion: 0 } };
  setClientSessionScope({ principalUid: 'user', memberId: 'member', householdId: 'house-a', sessionGeneration: 1 });
});
afterEach(clearClientSessionScope);

it('검증된 수신자의 지출 화면에서만 잔액을 구독하고 재로그인하면 이전 값을 버린다', () => {
  const scope = { principalUid: 'user', memberId: 'member', householdId: 'house-a', sessionGeneration: 1 } as const;
  Object.assign(mockHousehold.household, { id: 'house-a', protectedHome: true, devicePilot: true, androidBalanceViewerId: 'member' });
  Object.assign(mockHousehold, { currentMember: { id: 'member' }, isAuthenticated: true, isSessionVerified: false });
  setClientSessionScope({ ...scope, accessMode: 'member' });
  const home = renderHook((type: 'expense' | 'income') => useHomePreferences(type), { initialProps: 'expense' as 'expense' | 'income' });
  Object.assign(mockHousehold, { isSessionVerified: true });
  home.rerender('income');
  setClientSessionScope({ ...scope, accessMode: 'administrator-readonly' });
  home.rerender('expense');
  setClientSessionScope({ ...scope, accessMode: 'member' });
  Object.assign(mockHousehold.household, { androidBalanceViewerId: 'other' });
  home.rerender('expense');
  expect(mockBalance).not.toHaveBeenCalled();
  Object.assign(mockHousehold.household, { androidBalanceViewerId: 'member' });
  home.rerender('expense');
  expect(mockBalance).toHaveBeenCalledTimes(1);
  const publish = mockBalance.mock.calls[0][1];
  act(() => publish(0));
  expect(home.result.current.androidBalance).toBe(0);
  setClientSessionScope({ ...scope, accessMode: 'member', sessionGeneration: 2 });
  home.rerender('expense');
  expect(mockBalance.mock.results[0].value).toHaveBeenCalled();
  expect(home.result.current.androidBalance).toBeUndefined();
  act(() => mockBalance.mock.calls[1][1](98765));
  expect(home.result.current.androidBalance).toBe(98765);
  home.rerender('income');
  expect(home.result.current.androidBalance).toBeUndefined();
});

it('[T-HOME-003] 실제 조회 hook이 기본값에서 전달받은 canonical 구성·버전으로 갱신한다', () => {
  render(<Probe />);
  expect(screen.getByTestId('cards')).toHaveTextContent('monthlySpent/monthlyRemainingBudget');
  expect(screen.getByTestId('cards')).toHaveAttribute('data-ready', 'false');
  next(0, { left: 'YEARLY_EXPENSE' }, true);
  expect(screen.getByTestId('cards')).toHaveAttribute('data-ready', 'false');
  next(0, { left: 'YEARLY_EXPENSE', right: 'MONTHLY_REMAINING_BUDGET', aggregateVersion: 4 });
  expect(screen.getByTestId('cards')).toHaveAttribute('data-ready', 'true');
  expect(screen.getByTestId('cards')).toHaveTextContent('yearlySpent/monthlyRemainingBudget');
  expect(screen.getByTestId('cards')).toHaveAttribute('data-version', '4');
  next(0, { left: 'MONTHLY_EXPENSE', aggregateVersion: 1 }, true);
  expect(screen.getByTestId('cards')).toHaveTextContent('yearlySpent/monthlyRemainingBudget');
  expect(screen.getByTestId('cards')).toHaveAttribute('data-version', '4');
});

it('[T-HOME-003] 홈 설정을 읽는 여러 구독자은 같은 문서 상태를 사용하고 metadata 변경이 새 설정을 덮지 않는다', () => {
  const observer = jest.fn();
  const stop = subscribeToHomePreferencesDocument('house-a', observer);
  next(0, { left: 'YEARLY_EXPENSE', right: 'MONTHLY_REMAINING_BUDGET', aggregateVersion: 3 });
  const view = render(<Probe />);
  expect(mockListen).toHaveBeenCalledTimes(1);
  expect(screen.getByTestId('cards')).toHaveTextContent('yearlySpent/monthlyRemainingBudget');
  mockHousehold = { ...mockHousehold, household: { homeSummaryConfig: {
    leftCard: 'monthlyRemainingBudget', rightCard: 'monthlySpent',
  }, homeSummaryConfigVersion: 1 } };
  view.rerender(<Probe />);
  expect(screen.getByTestId('cards')).toHaveTextContent('yearlySpent/monthlyRemainingBudget');
  next(0, { left: 'MONTHLY_EXPENSE', right: 'YEARLY_EXPENSE', aggregateVersion: 4 });
  expect(screen.getByTestId('cards')).toHaveTextContent('monthlySpent/yearlySpent');
  expect(observer).toHaveBeenLastCalledWith(expect.objectContaining({ aggregateVersion: 4 }));
  stop();
});

it.each([
  { left: 'LOCAL_CURRENCY_BALANCE', right: 'MONTHLY_EXPENSE' },
  { left: 'MONTHLY_REMAINING_BUDGET', right: 'LOCAL_CURRENCY_BALANCE' },
])('[T-HOME-004][HOME-002] 잔액이 있는 구형 설정은 양쪽 모두 월 지출과 잔여 예산으로 표시한다 ($left)', settings => {
  render(<Probe />);
  next(0, { ...settings, aggregateVersion: 7 });
  expect(screen.getByTestId('cards')).toHaveTextContent('monthlySpent/monthlyRemainingBudget');
  expect(screen.getByTestId('cards')).toHaveAttribute('data-version', '7');
  expect(screen.getByTestId('cards')).toHaveAttribute('data-ready', 'true');
  expect(mockListen).toHaveBeenCalledTimes(1);
});

it('[T-HOME-003] 기존 중복 구성은 그대로 읽고 누락·미지원 값만 가구 기본값으로 해석한다', () => {
  render(<Probe />);
  next(0, { left: 'YEARLY_EXPENSE', right: 'YEARLY_EXPENSE', aggregateVersion: 2 });
  expect(screen.getByTestId('cards')).toHaveTextContent('yearlySpent/yearlySpent');
  next(0, { left: 'UNKNOWN', right: 'YEARLY_EXPENSE', aggregateVersion: 3 });
  expect(screen.getByTestId('cards')).toHaveTextContent('monthlySpent/yearlySpent');
});

it('[T-SYS-008][T-HOME-003] 다른 가구로 이동하면 이전 callback과 오류는 새 화면에 영향을 주지 않는다', () => {
  const view = render(<Probe />);
  next(0, { left: 'YEARLY_EXPENSE', right: 'MONTHLY_REMAINING_BUDGET', aggregateVersion: 9 });
  setClientSessionScope({ principalUid: 'user-b', memberId: 'member-b', householdId: 'house-b', sessionGeneration: 2 });
  mockHousehold = { ...mockHousehold, householdKey: 'house-b' };
  view.rerender(<Probe />);
  expect(screen.getByTestId('cards')).toHaveTextContent('monthlySpent/monthlyRemainingBudget');
  expect(screen.getByTestId('cards')).toHaveAttribute('data-ready', 'false');
  next(0, { left: 'YEARLY_EXPENSE', right: 'MONTHLY_REMAINING_BUDGET', aggregateVersion: 10 });
  act(() => mockListen.mock.calls[0][3](new Error('late')));
  expect(screen.getByTestId('cards')).toHaveTextContent('monthlySpent/monthlyRemainingBudget');
  expect(screen.getByTestId('cards')).toHaveAttribute('data-error', 'false');
  next(1, { left: 'MONTHLY_EXPENSE', right: 'YEARLY_EXPENSE', aggregateVersion: 1 });
  expect(screen.getByTestId('cards')).toHaveTextContent('monthlySpent/yearlySpent');
  expect(screen.getByTestId('cards')).toHaveAttribute('data-ready', 'true');
});

it('[T-HOME-003] 홈 설정 문서가 없다는 서버 응답도 정상 준비 완료이며 오류는 준비 완료가 아니다', () => {
  render(<Probe />);
  act(() => mockListen.mock.calls[0][3](new Error('unavailable')));
  expect(screen.getByTestId('cards')).toHaveAttribute('data-ready', 'false');
  expect(screen.getByTestId('cards')).toHaveAttribute('data-error', 'true');
  next(0);
  expect(screen.getByTestId('cards')).toHaveAttribute('data-ready', 'true');
  expect(screen.getByTestId('cards')).toHaveAttribute('data-error', 'false');
  expect(screen.getByTestId('cards')).toHaveTextContent('monthlySpent/monthlyRemainingBudget');
});

it('[T-HOME-003] 같은 가구도 새 로그인 세션에서는 이전 구독의 카드 설정을 표시하지 않는다', () => {
  const stop = subscribeToHomePreferencesDocument('house-a', jest.fn());
  next(0, { left: 'YEARLY_EXPENSE', aggregateVersion: 3 });
  const view = render(<Probe />);
  expect(screen.getByTestId('cards')).toHaveTextContent('yearlySpent');
  setClientSessionScope({ principalUid: 'other', memberId: 'other', householdId: 'house-a', sessionGeneration: 2 });
  view.rerender(<Probe />);
  expect(screen.getByTestId('cards')).toHaveAttribute('data-ready', 'false');
  expect(screen.getByTestId('cards')).not.toHaveTextContent('yearlySpent');
  next(1);
  expect(screen.getByTestId('cards')).toHaveAttribute('data-ready', 'true');
  expect(screen.getByTestId('cards')).toHaveTextContent('monthlySpent/monthlyRemainingBudget');
  stop();
});
