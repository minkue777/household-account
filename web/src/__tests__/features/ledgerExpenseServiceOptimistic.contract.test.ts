import { ledgerCommands } from '@/features/ledger/application/ledgerCommands';
import { clearClientSessionScope, setClientSessionScope } from '@/composition/clientSessionScope';
import { ledgerOptimisticProjection } from '@/features/ledger/application/ledgerOptimisticProjection';
import {
  mergeExpenses,
  addManualExpense,
  addManualMonthlySplit,
  deleteExpense,
  splitExpense,
  splitExpenseMonthly,
  unmergeExpense,
  updateExpense,
  updateExpenseCategory,
} from '@/lib/expenseService';
import { createHouseholdCommandId } from '@/platform/functions-api/householdCommandClient';
import type { LedgerTransactionCommandResult } from '@/platform/functions-api/householdCommandContract';
import type { Expense } from '@/types/expense';
import { TextEncoder } from 'node:util';

jest.mock('@/platform/functions-api/householdCommandClient', () => ({
  createHouseholdCommandId: jest.fn(),
}));

jest.mock('@/features/ledger/application/ledgerCommands', () => ({
  ledgerCommands: {
    record: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
    changeCategory: jest.fn(),
    recordMonthlySplit: jest.fn(),
    requestNotification: jest.fn(),
    splitExistingMonthly: jest.fn(),
    split: jest.fn(),
    merge: jest.fn(),
    unmerge: jest.fn(),
    cancelMonthlySplit: jest.fn(),
    reconfigureMonthlySplit: jest.fn(),
  },
}));

const mockedCommands = ledgerCommands as jest.Mocked<typeof ledgerCommands>;
const mockedCreateCommandId = createHouseholdCommandId as jest.MockedFunction<
  typeof createHouseholdCommandId
>;

function expense(overrides: Partial<Expense> = {}): Expense {
  return {
    id: 'expense-1',
    aggregateVersion: 3,
    date: '2026-07-22',
    time: '12:00',
    merchant: 'regional merchant',
    amount: 10_000,
    transactionType: 'expense',
    category: 'etc',
    cardType: 'local_currency',
    cardLastFour: 'regional-card(1234)',
    localCurrencyType: 'gyeonggi',
    memo: 'old memo',
    mergedFrom: [{ merchant: 'source', amount: 4_000, category: 'etc' }],
    splitGroupId: 'split-group-1',
    splitIndex: 1,
    splitTotal: 3,
    ...overrides,
  };
}

function commandResult(overrides: Partial<LedgerTransactionCommandResult> = {}) {
  return {
    transactionId: 'expense-1',
    householdId: 'house-1',
    transactionType: 'expense' as const,
    merchant: 'regional merchant',
    memo: 'new memo',
    amountInWon: 10_000,
    categoryId: 'ETC',
    accountingDate: '2026-07-22',
    localTime: '12:00',
    cardDisplay: 'server-captured-card(9999)',
    cardType: 'captured' as const,
    creatorMemberId: 'member-1',
    lifecycleState: 'active' as const,
    aggregateVersion: 4,
    ...overrides,
  } satisfies LedgerTransactionCommandResult;
}

describe('ledger expense service optimistic canonical contract', () => {
  const textEncoderDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'TextEncoder');
  beforeAll(() => Object.defineProperty(globalThis, 'TextEncoder', { configurable: true, value: TextEncoder }));
  afterAll(() => {
    if (textEncoderDescriptor) Object.defineProperty(globalThis, 'TextEncoder', textEncoderDescriptor);
    else Reflect.deleteProperty(globalThis, 'TextEncoder');
  });
  beforeEach(() => {
    jest.clearAllMocks();
    setClientSessionScope({ householdId: 'house-1', memberId: 'member-1', principalUid: 'uid', sessionGeneration: 1 });
    mockedCreateCommandId.mockReturnValue('merge-command-default');
    ledgerOptimisticProjection.reset();
  });

  afterEach(() => {
    clearClientSessionScope();
    jest.restoreAllMocks();
    ledgerOptimisticProjection.reset();
  });

  test.each([
    { name: '추가', run: () => addManualExpense('추가', 3000, 'etc', '2026-07-22') },
    { name: '수정', run: () => updateExpense('expense-1', { amount: 7000 }, 3) },
    { name: '삭제', run: () => deleteExpense('expense-1', 3) },
    { name: '합치기', run: () => mergeExpenses(expense(), expense({ id: 'other' })) },
    { name: '합치기 취소', run: () => unmergeExpense(expense()) },
    { name: '신규 월 분할', run: () => addManualMonthlySplit('호텔', 20000, 'etc', '2026-07-22', 2) },
    { name: '기존 월 분할', run: () => splitExpenseMonthly(expense(), 3) },
    { name: '항목 분할', run: () => splitExpense(expense(), [
      { merchant: '식품', amount: 4000, category: 'food' }, { merchant: '기타', amount: 6000, category: 'etc' },
    ]) },
  ])('$name 요청 전 같은 가구의 다른 사용자로 바뀌면 전송을 중단하고 미확정 변경을 되돌린다', async ({ run }) => {
    const rendered: Expense[][] = [];
    const subscription = ledgerOptimisticProjection.subscribe(items => rendered.push(items), () => true, 'house-1');
    subscription.publish([expense(), expense({ id: 'other' })], 'server');
    const before = rendered.at(-1);
    const pending = run();
    setClientSessionScope({ householdId: 'house-1', principalUid: 'other-uid', memberId: 'other-member', sessionGeneration: 2 });
    await expect(pending).rejects.toThrow('세션');
    for (const command of Object.values(mockedCommands)) expect(command).not.toHaveBeenCalled();
    expect(rendered.at(-1)).toEqual(before);
    subscription.dispose();
  });

  test.each(['성공', '실패'])('[T-LED-008] 삭제는 즉시 목록·합계에서 제외하고 서버 %s에 따라 확정하거나 원복한다', async (outcome) => {
    const rendered: Expense[][] = [];
    const subscription = ledgerOptimisticProjection.subscribe(items => rendered.push(items), () => true, 'house-1');
    const original = expense({ tags: ['여행'] });
    subscription.publish([original], 'server');
    let resolve!: (result: LedgerTransactionCommandResult) => void;
    let reject!: (error: Error) => void;
    mockedCommands.delete.mockReturnValue(new Promise((yes, no) => { resolve = yes; reject = no; }));
    const deletion = deleteExpense(original.id, original.aggregateVersion);
    expect(rendered.at(-1)).toEqual([]);
    if (outcome === '성공') {
      resolve(commandResult({ lifecycleState: 'deleted' }));
      await deletion;
      subscription.publish([original], 'server');
      expect(rendered.at(-1)).toEqual([]);
    } else {
      const rejected = expect(deletion).rejects.toThrow('DELETE_REJECTED');
      reject(new Error('DELETE_REJECTED'));
      await rejected;
      expect(rendered.at(-1)).toEqual([original]);
      expect(rendered.at(-1)!.reduce((total, item) => total + item.amount, 0)).toBe(original.amount);
    }
    expect(mockedCommands.delete).toHaveBeenCalledWith('house-1', original.id, original.aggregateVersion);
    subscription.dispose();
  });

  test('[T-LED-011][LED-011] 수동 지출과 월 분할의 태그가 명령까지 전달된다', async () => {
    mockedCommands.record.mockResolvedValue(commandResult({ tags: ['2026부산여행'] }));
    mockedCommands.recordMonthlySplit.mockResolvedValue({ transactionIds: ['part-1', 'part-2'], splitGroupId: 'group' });
    await addManualExpense('부산식당', 10000, 'food', '2026-09-18', undefined, 'expense', [' #2026부산여행 ']);
    await addManualMonthlySplit('호텔', 20000, 'etc', '2026-09-18', 2, undefined, ['2026부산여행']);
    expect(mockedCommands.record.mock.calls[0][1].tags).toEqual(['2026부산여행']);
    expect(mockedCommands.recordMonthlySplit.mock.calls[0][1].tags).toEqual(['2026부산여행']);
  });

  test('[T-LED-011][LED-011] 태그 변경은 검색 projection에 즉시 반영되며 명령 거부 시 이전 태그로 복구된다', async () => {
    const rendered: Expense[][] = [];
    const subscription = ledgerOptimisticProjection.subscribe(items => rendered.push(items),
      item => item.tags?.includes('2026부산여행') === true, 'house-1');
    const original = expense({ tags: ['2026부산여행'] });
    subscription.publish([original], 'server');
    let reject!: (error: Error) => void;
    mockedCommands.update.mockReturnValue(new Promise((_, no) => { reject = no; }));
    const operation = updateExpense(original.id, { tags: [] }, original.aggregateVersion);
    expect(rendered.at(-1)).toEqual([]);
    reject(new Error('저장 실패'));
    await expect(operation).rejects.toThrow('저장 실패');
    expect(rendered.at(-1)).toEqual([original]);
    subscription.dispose();
  });

  test('[T-LED-012][LED-012] 합친 지출은 양쪽 태그를 보존하며 되돌리기 원본에는 각각의 태그를 유지한다', async () => {
    const rendered: Expense[][] = [];
    const subscription = ledgerOptimisticProjection.subscribe(items => rendered.push(items), () => true, 'house-1');
    const target = expense({ id: 'target', tags: ['2026부산여행', '휴가'], mergedFrom: undefined });
    const source = expense({ id: 'source', tags: ['2026부산여행', '가족모임'], mergedFrom: undefined });
    subscription.publish([target, source], 'server');
    mockedCommands.merge.mockResolvedValue({ transactionId: 'merged:merge-command-default' });
    await mergeExpenses(target, source);
    expect(rendered.at(-1)?.[0].tags).toEqual(['2026부산여행', '휴가', '가족모임']);
    expect(rendered.at(-1)?.[0].mergedFrom?.map(item => item.tags)).toEqual([target.tags, source.tags]);
    subscription.dispose();
  });

  test.each([
    ['update', true], ['update', false],
    ['category', true], ['category', false],
  ] as const)('%s의 늦은 응답(%s)은 reset 이후 새 projection을 덮지 않는다', async (kind, succeeds) => {
    let resolve!: (value: LedgerTransactionCommandResult) => void;
    let reject!: (error: Error) => void;
    const response = new Promise<LedgerTransactionCommandResult>((yes, no) => { resolve = yes; reject = no; });
    const oldSubscription = ledgerOptimisticProjection.subscribe(() => {}, () => true, 'house-1');
    oldSubscription.publish([expense()], 'server');
    mockedCommands.update.mockReturnValue(response);
    mockedCommands.changeCategory.mockReturnValue(response);
    const operation = kind === 'update'
      ? updateExpense('expense-1', { memo: 'old request' }, 3)
      : updateExpenseCategory('expense-1', 'food', 3);

    ledgerOptimisticProjection.reset();
    const rendered: Expense[][] = [];
    const newSubscription = ledgerOptimisticProjection.subscribe(items => rendered.push(items), () => true, 'house-1');
    const latest = expense({ aggregateVersion: 10, memo: 'new session', category: 'living' });
    newSubscription.publish([latest], 'server');
    if (succeeds) {
      resolve(commandResult());
      await operation;
    } else {
      reject(new Error('old request failed'));
      await expect(operation).rejects.toThrow('old request failed');
    }
    expect(rendered.at(-1)).toEqual([latest]);
    newSubscription.dispose();
  });

  test('update response preserves UI provenance and split/merge metadata absent from the command result', async () => {
    const rendered: Expense[][] = [];
    const subscription = ledgerOptimisticProjection.subscribe(
      (items) => rendered.push(items),
      () => true,
      'house-1'
    );
    subscription.publish([expense()], 'server');
    mockedCommands.update.mockResolvedValue(commandResult());

    await updateExpense('expense-1', { memo: 'new memo' }, 3);

    expect(rendered.at(-1)?.[0]).toMatchObject({
      aggregateVersion: 4,
      memo: 'new memo',
      cardType: 'local_currency',
      cardLastFour: 'regional-card(1234)',
      localCurrencyType: 'gyeonggi',
      splitGroupId: 'split-group-1',
      splitIndex: 1,
      splitTotal: 3,
      mergedFrom: [{ merchant: 'source', amount: 4_000, category: 'etc' }],
    });
  });

  test('category response preserves the same provenance while applying authoritative category/version', async () => {
    const rendered: Expense[][] = [];
    const subscription = ledgerOptimisticProjection.subscribe(
      (items) => rendered.push(items),
      () => true,
      'house-1'
    );
    subscription.publish([expense()], 'server');
    mockedCommands.changeCategory.mockResolvedValue(
      commandResult({ categoryId: 'FOOD', memo: 'old memo' })
    );

    await updateExpenseCategory('expense-1', 'food', 3);

    expect(rendered.at(-1)?.[0]).toMatchObject({
      aggregateVersion: 4,
      category: 'food',
      cardType: 'local_currency',
      cardLastFour: 'regional-card(1234)',
      localCurrencyType: 'gyeonggi',
      splitGroupId: 'split-group-1',
      splitIndex: 1,
      splitTotal: 3,
    });
  });

  test('지출 나누기는 원본만 먼저 숨기지 않고 서버 snapshot에서 파생 항목으로 교체한다', async () => {
    const rendered: Expense[][] = [];
    const subscription = ledgerOptimisticProjection.subscribe(
      (items) => rendered.push(items),
      () => true,
      'house-1'
    );
    const original = expense({ id: 'item-split-source' });
    const derived = [
      expense({
        id: 'item-split-derived-1',
        aggregateVersion: 1,
        merchant: '첫 항목',
        amount: 4_000,
      }),
      expense({
        id: 'item-split-derived-2',
        aggregateVersion: 1,
        merchant: '둘째 항목',
        amount: 6_000,
      }),
    ];
    subscription.publish([original], 'server');
    mockedCommands.split.mockResolvedValue(derived.map(({ id }) => id));

    await splitExpense(original, [
      { merchant: '첫 항목', amount: 4_000, category: 'etc' },
      { merchant: '둘째 항목', amount: 6_000, category: 'etc' },
    ]);

    expect(rendered.at(-1)).toEqual([original]);
    expect(rendered).not.toContainEqual([]);

    subscription.publish(derived, 'server');
    expect(rendered.at(-1)).toHaveLength(2);
    expect(rendered.at(-1)).toEqual(expect.arrayContaining(derived));
    expect(rendered).not.toContainEqual([]);
    subscription.dispose();
  });

  test('기존 지출 월 분할도 원본과 파생 항목 사이에 빈 목록을 만들지 않는다', async () => {
    const rendered: Expense[][] = [];
    const subscription = ledgerOptimisticProjection.subscribe(
      (items) => rendered.push(items),
      () => true,
      'house-1'
    );
    const original = expense({ id: 'monthly-split-source' });
    const firstInstallment = expense({
      id: 'monthly-split-derived-1',
      aggregateVersion: 1,
      merchant: 'regional merchant (1/2)',
      amount: 5_000,
      splitGroupId: 'monthly-group:command-1',
      splitIndex: 1,
      splitTotal: 2,
    });
    subscription.publish([original], 'server');
    mockedCommands.splitExistingMonthly.mockResolvedValue({
      transactionIds: [
        'monthly-split-derived-1',
        'monthly-split-derived-2',
      ],
      splitGroupId: 'monthly-group:command-1',
    });

    await splitExpenseMonthly(original, 2);

    expect(rendered.at(-1)).toEqual([original]);
    expect(rendered).not.toContainEqual([]);

    // 현재 월 구독에는 첫 회차만 들어오며, Firestore transaction snapshot이
    // superseded 원본과 active 파생 항목을 한 번에 교체합니다.
    subscription.publish([firstInstallment], 'server');
    expect(rendered.at(-1)).toEqual([firstInstallment]);
    expect(rendered).not.toContainEqual([]);
    subscription.dispose();
  });

  test('merge는 old target을 갱신하지 않고 두 원본을 새 merged aggregate로 교체한다', async () => {
    const rendered: Expense[][] = [];
    const subscription = ledgerOptimisticProjection.subscribe(
      (items) => rendered.push(items),
      () => true,
      'house-1'
    );
    const target = expense({
      id: 'target',
      amount: 10_000,
      aggregateVersion: 3,
      mergedFrom: undefined,
    });
    const source = expense({
      id: 'source',
      merchant: 'source merchant',
      amount: 4_000,
      aggregateVersion: 5,
      mergedFrom: undefined,
    });
    subscription.publish([target, source], 'server');
    mockedCreateCommandId.mockReturnValue('merge-command-1');
    mockedCommands.merge.mockResolvedValue({
      transactionId: 'merged:merge-command-1',
    });

    const mergedId = await mergeExpenses(target, source);

    expect(mergedId).toBe('merged:merge-command-1');
    expect(rendered.at(-1)).toEqual([
      expect.objectContaining({
        id: 'merged:merge-command-1',
        aggregateVersion: 1,
        amount: 14_000,
        mergeLeafIds: ['target', 'source'],
      }),
    ]);
    expect(rendered.at(-1)?.some(({ id }) => id === 'target')).toBe(false);
    expect(mockedCommands.merge).toHaveBeenCalledWith(
      'house-1',
      'target',
      3,
      'source',
      5,
      'merge-command-1'
    );
    subscription.dispose();
  });

  test('서버 snapshot 전 연속 합치기도 optimistic merged ID를 다음 target으로 사용한다', async () => {
    const rendered: Expense[][] = [];
    const subscription = ledgerOptimisticProjection.subscribe(
      (items) => rendered.push(items),
      () => true,
      'house-1'
    );
    const target = expense({ id: 'target', amount: 10_000, mergedFrom: undefined });
    const source = expense({ id: 'source', amount: 4_000, mergedFrom: undefined });
    const third = expense({
      id: 'third',
      aggregateVersion: 2,
      amount: 6_000,
      mergedFrom: undefined,
    });
    subscription.publish([target, source, third], 'server');
    mockedCreateCommandId
      .mockReturnValueOnce('merge-command-1')
      .mockReturnValueOnce('merge-command-2');
    mockedCommands.merge
      .mockResolvedValueOnce({ transactionId: 'merged:merge-command-1' })
      .mockResolvedValueOnce({ transactionId: 'merged:merge-command-2' });

    await mergeExpenses(target, source);
    expect(rendered.at(-1)?.map(({ id }) => id)).toEqual(
      expect.arrayContaining(['merged:merge-command-1', 'third'])
    );
    expect(rendered.at(-1)?.some(({ id }) => id === 'target')).toBe(false);
    const firstMerged = rendered.at(-1)?.find(
      ({ id }) => id === 'merged:merge-command-1'
    );
    expect(firstMerged).toBeDefined();

    await mergeExpenses(firstMerged!, third);

    expect(mockedCommands.merge).toHaveBeenNthCalledWith(
      2,
      'house-1',
      'merged:merge-command-1',
      1,
      'third',
      2,
      'merge-command-2'
    );
    expect(rendered.at(-1)?.map(({ id }) => id)).toEqual([
      'merged:merge-command-2',
    ]);
    subscription.dispose();
  });

  test('합친 거래 ID가 이미 있으면 가려진 두 원본을 복구하고 저장을 요청하지 않는다', async () => {
    const rendered: Expense[][] = [];
    const subscription = ledgerOptimisticProjection.subscribe(items => rendered.push(items), () => true, 'house-1');
    const target = expense({ id: 'target' });
    const source = expense({ id: 'source' });
    const existing = expense({ id: 'merged:duplicate', amount: 7_000 });
    subscription.publish([target, source, existing], 'server');
    const original = rendered.at(-1);
    mockedCreateCommandId.mockReturnValueOnce('duplicate');

    await expect(mergeExpenses(target, source)).rejects.toThrow('ENTITY_ALREADY_EXISTS');

    expect(mockedCommands.merge).not.toHaveBeenCalled();
    expect(rendered.at(-1)).toEqual(original);
    subscription.dispose();
  });

  test('merge command 거부 시 target/source 삭제와 새 merged 생성 overlay를 모두 rollback한다', async () => {
    const rendered: Expense[][] = [];
    const subscription = ledgerOptimisticProjection.subscribe(
      (items) => rendered.push(items),
      () => true,
      'house-1'
    );
    const target = expense({ id: 'target', amount: 10_000, mergedFrom: undefined });
    const source = expense({ id: 'source', amount: 4_000, mergedFrom: undefined });
    subscription.publish([target, source], 'server');
    mockedCreateCommandId.mockReturnValue('merge-command-rejected');
    mockedCommands.merge.mockRejectedValue(new Error('VERSION_MISMATCH'));

    await expect(mergeExpenses(target, source)).rejects.toThrow('VERSION_MISMATCH');

    expect(rendered.at(-1)?.map(({ id }) => id).sort()).toEqual([
      'source',
      'target',
    ]);
    expect(rendered.at(-1)?.some(({ id }) => id.startsWith('merged:'))).toBe(false);
    subscription.dispose();
  });

  test('mergeLeafIds만 있는 서버 병합 거래도 되돌리기 command를 실행한다', async () => {
    const merged = expense({
      id: 'merged:server-command',
      aggregateVersion: 1,
      mergedFrom: undefined,
      mergeLeafIds: ['target', 'source'],
    });
    mockedCommands.unmerge.mockResolvedValue(['target', 'source']);

    await expect(unmergeExpense(merged)).resolves.toEqual(['target', 'source']);
    expect(mockedCommands.unmerge).toHaveBeenCalledWith(
      'house-1',
      'merged:server-command',
      1
    );
  });
});
