import { clearClientSessionScope, setClientSessionScope } from '@/composition/clientSessionScope';
import { restoreItemSplit } from '@/lib/expenseService';
import { runCancelSplitGroupAction, runRestoreItemSplitAction, runSplitMonthsAction, runUpdateSplitGroupAction } from '@/lib/utils/monthlySplitActions';
import { getDocs } from '@/platform/read-model/firestoreReadModel';
import type { Expense } from '@/types/expense';

const mockExecute = jest.fn();
jest.mock('@/composition/webCommandRuntime', () => ({
  getHouseholdCommandClient: () => ({ execute: mockExecute }),
}));
jest.mock('@/platform/read-model/firestoreReadModel', () => ({
  collection: jest.fn(), query: jest.fn(), where: jest.fn(), db: {}, getDocs: jest.fn(),
}));

const scope = { principalUid: 'user-1', householdId: 'house-1', memberId: 'member-1', sessionGeneration: 1 };
const expense: Expense = {
  id: 'first', date: '2026-01-31', merchant: '가구점', amount: 5000,
  aggregateVersion: 3, category: 'living', splitGroupId: 'group', splitIndex: 1, splitTotal: 2,
};
const group = { docs: [
  { id: 'second', data: () => ({ accountingDate: '2026-02-28', aggregateVersion: 7, splitIndex: 2 }) },
  { id: 'first', data: () => ({ accountingDate: '2026-01-31', aggregateVersion: 3, splitIndex: 1 }) },
] } as unknown as Awaited<ReturnType<typeof getDocs>>;
const read = jest.mocked(getDocs);

beforeEach(() => {
  setClientSessionScope(scope);
  read.mockReset().mockResolvedValue(group);
  mockExecute.mockReset().mockResolvedValue({ splitGroupId: 'new-group' });
});
afterEach(clearClientSessionScope);

test.each([
  { action: '월 분할', run: runSplitMonthsAction },
  { action: '월 분할 취소', run: runCancelSplitGroupAction },
  { action: '개월 변경', run: runUpdateSplitGroupAction },
])('$action 버튼을 누른 직후 계정이 바뀌면 새 가구의 원장을 읽거나 수정하지 않는다', async ({ run }) => {
  const options = { expense, months: 3, newMonths: 3, alertFn: jest.fn(), onSuccess: jest.fn() };
  const pending = run(options);
  setClientSessionScope({ ...scope, householdId: 'house-2', sessionGeneration: 2 });
  await pending;
  expect(read).not.toHaveBeenCalled();
  expect(mockExecute).not.toHaveBeenCalled();
  expect(options.onSuccess).not.toHaveBeenCalled();
  expect(options.alertFn).toHaveBeenCalledTimes(1);
});

describe.each([
  { label: '취소', run: runCancelSplitGroupAction, command: 'ledger.cancel-monthly-split.v1', extra: {} },
  { label: '개월 수 변경', run: runUpdateSplitGroupAction, command: 'ledger.reconfigure-monthly-split.v1', extra: { months: 3 } },
])('[T-LED-002] 월 분할 $label', ({ run, command, extra }) => {
  test('다른 달의 원본 조회 실패 시 저장을 막고 재시도 시 그룹 전체의 버전을 전달한다', async () => {
    const options = { expense, newMonths: 3, alertFn: jest.fn(), onSuccess: jest.fn() };
    read.mockRejectedValueOnce(new Error('offline'));
    await run(options);
    expect(mockExecute).not.toHaveBeenCalled();
    expect(options.onSuccess).not.toHaveBeenCalled();
    expect(options.alertFn).toHaveBeenCalledTimes(1);

    await run(options);
    expect(mockExecute).toHaveBeenCalledTimes(1);
    expect(mockExecute).toHaveBeenCalledWith(command, {
      splitGroupId: 'group', expectedVersions: { first: 3, second: 7 }, ...extra,
    }, { householdId: scope.householdId });
    expect(options.onSuccess).toHaveBeenCalledTimes(1);
  });

  test('저장 요청 후 전환한 가구에서는 이전 요청의 성공으로 화면을 바꾸지 않는다', async () => {
    const options = { expense, newMonths: 3, alertFn: jest.fn(), onSuccess: jest.fn() };
    mockExecute.mockImplementationOnce(async () => {
      setClientSessionScope({ ...scope, householdId: 'house-2' });
      return { splitGroupId: 'new-group' };
    });
    await run(options);
    expect(mockExecute).toHaveBeenCalledTimes(1);
    expect(mockExecute.mock.calls[0][2]).toEqual({ householdId: scope.householdId });
    expect(options.onSuccess).not.toHaveBeenCalled();
    expect(options.alertFn).not.toHaveBeenCalled();
  });

  test.each([
    { householdId: 'house-2' }, { principalUid: 'user-2' }, { memberId: 'member-2' },
    { sessionGeneration: 2 }, { accessMode: 'administrator-readonly' as const }, null,
  ])('그룹 조회 중 세션이 바뀌면 이전 거래를 새 세션에서 변경하지 않는다 %j', async change => {
    const options = { expense, newMonths: 3, alertFn: jest.fn(), onSuccess: jest.fn() };
    read.mockImplementationOnce(async () => {
      if (change) setClientSessionScope({ ...scope, ...change });
      else clearClientSessionScope();
      return group;
    });
    await run(options);
    expect(mockExecute).not.toHaveBeenCalled();
    expect(options.onSuccess).not.toHaveBeenCalled();
    expect(options.alertFn).toHaveBeenCalledWith(expect.stringContaining('오류'));
  });
});

describe('항목 분할 원본 되돌리기', () => {
  const selected: Expense = {
    id: 'selected', date: '2026-02-01', merchant: '마트', amount: 4000,
    aggregateVersion: 3, category: 'food', derivedFromTransactionId: 'original',
  };

  test('항목 복원 직후 로그아웃하면 새 세션에서 원본을 조회하지 않는다', async () => {
    const pending = runRestoreItemSplitAction(selected);
    clearClientSessionScope();
    await expect(pending).rejects.toThrow('세션');
    expect(read).not.toHaveBeenCalled();
    expect(mockExecute).not.toHaveBeenCalled();
  });

  test('삭제·대체된 항목은 제외하고, 편집한 항목은 사용자가 확인한 버전으로 충돌을 검사한다', async () => {
    read.mockResolvedValueOnce({ docs: [
      { id: 'selected', data: () => ({ aggregateVersion: 4 }) },
      { id: 'sibling', data: () => ({ aggregateVersion: 7 }) },
      { id: 'removed', data: () => ({ lifecycleState: 'deleted', aggregateVersion: 6 }) },
      { id: 'replaced', data: () => ({ lifecycleState: 'superseded', aggregateVersion: 5 }) },
      { id: 'legacy', data: () => ({ deletedAt: '2026-02-03' }) },
    ] } as unknown as Awaited<ReturnType<typeof getDocs>>);
    mockExecute.mockResolvedValueOnce({ transactionId: 'original' });
    await restoreItemSplit(selected);
    expect(mockExecute).toHaveBeenCalledWith('ledger.restore-item-split.v1', {
      sourceId: 'original', expectedVersions: { selected: 3, sibling: 7 },
    }, { householdId: scope.householdId });
  });

  test.each([
    { label: '가구 전환', change: () => setClientSessionScope({ ...scope, householdId: 'house-2' }) },
    { label: '로그아웃', change: clearClientSessionScope },
  ])('다른 분할 항목 조회 중 $label 시 복원 명령을 보내지 않는다', async ({ change }) => {
    read.mockImplementationOnce(async () => {
      change();
      return group;
    });
    await expect(restoreItemSplit(selected)).rejects.toThrow('세션');
    expect(mockExecute).not.toHaveBeenCalled();
  });
});
