import { clearClientSessionScope, setClientSessionScope } from '@/composition/clientSessionScope';
const mockOnSnapshot = jest.fn();
const mockGetDocsFromServer = jest.fn();
const mockOneTimeRead = jest.fn();
const mockGetDocFromServer = jest.fn();
const mockWhere = jest.fn((...args: unknown[]) => ({ kind: 'where', args }));

jest.mock('@/platform/read-model/firestoreReadModel', () => ({
  db: { kind: 'db' },
  collection: jest.fn((...segments: unknown[]) => ({ kind: 'collection', segments })),
  doc: jest.fn((...segments: unknown[]) => ({ kind: 'document', segments })),
  getDocsFromServer: (...args: unknown[]) => mockGetDocsFromServer(...args),
  getDocFromServer: (...args: unknown[]) => mockGetDocFromServer(...args),
  query: jest.fn((...constraints: unknown[]) => ({ kind: 'query', constraints })),
  where: (...args: unknown[]) => mockWhere(...args),
  orderBy: jest.fn((...args: unknown[]) => ({ kind: 'orderBy', args })),
  onSnapshot: (...args: unknown[]) => mockOnSnapshot(...args),
  onDocumentSnapshot: (...args: unknown[]) => mockOnSnapshot(...args),
  timestampToDate: (value: unknown) => value instanceof Date ? value : undefined,
}));

jest.mock('@/platform/read-model/firestoreServerReadModel', () => ({
  db: {},
  collection: (_db: unknown, ...path: string[]) => path.join('/'),
  query: (...parts: unknown[]) => parts,
  where: (...args: unknown[]) => mockWhere(...args),
  getDocsFromServer: (...args: unknown[]) => mockOneTimeRead(...args),
}));

jest.mock('@/features/ledger/application/ledgerOptimisticProjection', () => ({
  ledgerOptimisticProjection: {
    subscribe: (
      callback: (items: unknown[]) => void,
      predicate: (item: unknown) => boolean
    ) => ({
      publish: (items: unknown[]) => callback(items.filter(predicate)),
      dispose: jest.fn(),
    }),
  },
}));

import { subscribeToCategoryCatalog } from '@/features/category-budget/application/categoryCatalog';
import {
  readMonthlyTransactionsForPrefetch,
  subscribeToMonthlyTransactions,
} from '@/lib/expenseService';
import { getHousehold } from '@/lib/householdService';
import { householdFromResolution, householdToResolutionView, mergeHouseholdMembers, sameHousehold } from '@/features/access-household/application/householdReadModel';
import { decodeSignedInUserResolution } from '@/features/access-household/application/signedInUserResolution';

function listenerArguments() {
  const [, options, next, error] = mockOnSnapshot.mock.calls.at(-1) as [
    unknown,
    { includeMetadataChanges: boolean },
    (snapshot: any) => void,
    (error: unknown) => void,
  ];
  return { options, next, error };
}

describe('가구 조회와 가구원 변경의 응답 순서', () => {
  const self = { id: 'self', name: '본인', aggregateVersion: 1 };
  const other = { id: 'other', name: '가구원', aggregateVersion: 1 };
  const household = { id: 'home', name: '가구', createdAt: new Date(0), members: [self, other] };

  it('이름을 바꾼 뒤 이전 조회가 도착해도 본인과 다른 가구원의 최신 이름을 유지한다', () => {
    const renamed = { ...self, name: '변경한 이름', aggregateVersion: 3 };
    const updated = { ...other, name: '새 이름', aggregateVersion: 2 };
    const current = { ...household, members: [renamed, updated] };
    const result = mergeHouseholdMembers(household, self, current, renamed);
    expect(result.self).toEqual(renamed);
    expect(result.nextHousehold.members).toEqual([renamed, updated]);
  });

  it('조회에서 본인이 누락되면 확인된 본인만 보충하고 탈퇴한 가구원은 복원하지 않는다', () => {
    const loaded = { ...household, members: [] };
    const result = mergeHouseholdMembers(loaded, self, household, self);
    expect(result.nextHousehold.members).toEqual([self]);
    expect(loaded.members).toEqual([]);
  });
});

describe('가계부 첫 화면 server-first 조회 계약', () => {
  beforeEach(() => {
    setClientSessionScope({ sessionGeneration: 1, principalUid: 'uid-1', householdId: 'household-1', memberId: 'member-1', accessMode: 'member' });
    mockOnSnapshot.mockReset();
    mockOnSnapshot.mockReturnValue(jest.fn());
    mockGetDocsFromServer.mockReset();
    mockOneTimeRead.mockReset();
    mockGetDocFromServer.mockReset();
    mockWhere.mockClear();
  });

  it('서버 조회와 세션 복원은 잘못된 홈 카드만 기본값으로 바꾸고 유효한 선택은 유지한다', async () => {
    const household = {
      id: 'household-1', name: '가계부', createdAt: '2026-09-16T00:00:00.000Z',
      members: [{ id: 'member-1', name: '멤버', aggregateVersion: 1 }],
      homeSummaryConfig: { leftCard: 'yearlySpent', rightCard: 'removed-card' },
    };
    mockGetDocFromServer.mockResolvedValue({
      id: household.id, exists: () => true,
      data: () => ({ ...household, createdAt: new Date(household.createdAt) }),
    });
    const restored = householdFromResolution({
      kind: 'membership-found', household,
      membership: {
        householdId: household.id, memberId: 'member-1', displayName: '멤버',
        aggregateVersion: 1, status: 'active', capabilities: ['household.read'],
      },
    });
    const expected = { leftCard: 'yearlySpent', rightCard: 'monthlyRemainingBudget' };
    expect(restored?.homeSummaryConfig).toEqual(expected);
    expect((await getHousehold(household.id)).homeSummaryConfig).toEqual(expected);
  });

  it('가구 직접 조회와 로그인 응답에서 같은 잔액 수신자를 복원하고 지정 해제도 감지한다', async () => {
    const householdId = 'household-1', memberId = 'member-1';
    const data = {
      name: '가계부', createdAt: new Date(0), members: [{ id: memberId, name: '회원', aggregateVersion: 1 }],
      devicePilot: true, encryptionVersion: 1, androidBalance: { viewerMemberId: memberId },
    };
    mockGetDocFromServer.mockResolvedValue({ id: householdId, exists: () => true, data: () => data });
    const direct = await getHousehold(householdId);
    expect(direct.androidBalanceViewerId).toBe(memberId);
    const decoded = decodeSignedInUserResolution({
      kind: 'membership-found', household: householdToResolutionView(direct),
      membership: { householdId, memberId, displayName: '회원', aggregateVersion: 1, status: 'active', capabilities: [] },
    });
    if (decoded?.kind !== 'membership-found') throw new Error('회원 응답 복원 실패');
    expect(householdFromResolution(decoded)?.androidBalanceViewerId).toBe(memberId);
    expect(sameHousehold(direct, { ...direct, androidBalanceViewerId: undefined })).toBe(false);
  });

  it('월 원장은 지출과 수입을 하나로 구독하고 cache가 아닌 서버 snapshot부터 방출한다', () => {
    const callback = jest.fn();
    subscribeToMonthlyTransactions(2026, 7, callback);
    const { options, next } = listenerArguments();

    expect(options).toEqual({ includeMetadataChanges: true });
    next({
      metadata: { fromCache: true },
      docs: [{
        id: 'cached-expense',
        data: () => ({
          householdId: 'household-1',
          date: '2026-07-26',
          time: '09:00',
          merchant: '이전 값',
          amount: 1_000,
          category: 'etc',
        }),
      }],
    });
    expect(callback).not.toHaveBeenCalled();

    next({
      metadata: { fromCache: false },
      docs: [{
        id: 'server-expense',
        data: () => ({
          householdId: 'household-1',
          date: '2026-07-26',
          time: '10:00',
          merchant: '최신 값',
          amount: 2_000,
          category: 'etc',
        }),
      }, {
        id: 'server-income',
        data: () => ({
          householdId: 'household-1',
          date: '2026-07-25',
          time: '09:00',
          merchant: '급여',
          amount: 3_000_000,
          category: 'income',
          transactionType: 'income',
        }),
      }, {
        id: 'server-split-part',
        data: () => ({
          householdId: 'household-1',
          date: '2026-07-24',
          time: '08:00',
          merchant: '테스트 (1/2)',
          amount: 1_000,
          category: 'etc',
          splitGroupId: 'split-group-1',
          splitGroup: {
            groupId: 'split-group-1',
            index: 1,
            total: 2,
            originalId: 'server-split-original',
          },
        }),
      }, {
        id: 'server-local-currency-expense',
        data: () => ({
          householdId: 'household-1',
          date: '2026-07-23',
          time: '18:00',
          merchant: '지역화폐 가맹점',
          amount: 5_000,
          category: 'etc',
          cardType: 'captured',
          localCurrencyType: 'gyeonggi',
        }),
      }],
    });
    expect(callback).toHaveBeenLastCalledWith([
      expect.objectContaining({
        id: 'server-expense',
        merchant: '최신 값',
        transactionType: 'expense',
      }),
      expect.objectContaining({
        id: 'server-income',
        merchant: '급여',
        transactionType: 'income',
      }),
      expect.objectContaining({
        id: 'server-split-part',
        splitGroupId: 'split-group-1',
        splitOriginalId: 'server-split-original',
      }),
      expect.objectContaining({
        id: 'server-local-currency-expense',
        cardType: 'captured',
        localCurrencyType: 'gyeonggi',
      }),
    ]);
    expect(mockWhere).not.toHaveBeenCalledWith(
      'transactionType',
      '==',
      expect.anything()
    );
  });

  it('[T-LED-004][LED-010] production-shaped 지역화폐 거래 41건의 유형을 read model에 보존한다', () => {
    const callback = jest.fn();
    subscribeToMonthlyTransactions(2026, 8, callback);
    const { next } = listenerArguments();
    const documents = Array.from({ length: 41 }, (_, index) => ({
      id: `gyeonggi-${index + 1}`,
      data: () => ({
        householdId: 'household-1',
        transactionType: 'expense',
        date: '2026-08-31',
        time: '20:28',
        merchant: `경기 가맹점 ${index + 1}`,
        amount: 1_000 + index,
        categoryId: 'etc',
        cardType: 'captured',
        localCurrencyType: 'gyeonggi',
        lifecycleState: 'active',
        aggregateVersion: 1,
      }),
    }));

    next({ metadata: { fromCache: false }, docs: documents });

    const mapped = callback.mock.calls.at(-1)?.[0] as Array<{
      cardType?: string;
      localCurrencyType?: string;
    }>;
    expect(mapped).toHaveLength(41);
    expect(mapped.every(
      ({ cardType, localCurrencyType }) =>
        cardType === 'captured' && localCurrencyType === 'gyeonggi'
    )).toBe(true);
  });

  it('가구 이름과 구성도 cache가 아닌 서버 document에서 읽는다', async () => {
    mockGetDocFromServer.mockResolvedValue({
      id: 'household-1',
      exists: () => true,
      data: () => ({
        name: '서버 가계부',
        createdAt: new Date('2026-07-26T00:00:00.000Z'),
        members: [{ id: 'member-1', name: '가람', aggregateVersion: 3 }],
      }),
    });

    await expect(getHousehold('household-1')).resolves.toEqual(
      expect.objectContaining({ id: 'household-1', name: '서버 가계부' })
    );
    expect(mockGetDocFromServer).toHaveBeenCalledTimes(1);
  });

  it('관리자 계정도 자기 가구의 가구원으로 로그인한 경우에만 보호된 가계부를 연다', async () => {
    mockGetDocFromServer.mockResolvedValue({
      id: 'household-1', exists: () => true, data: () => ({ name: '가구', encryptionVersion: 1 }),
    });
    await expect(getHousehold('household-1')).resolves.toMatchObject({ name: '가구' });
    clearClientSessionScope();
    await expect(getHousehold('household-1')).rejects.toThrow('가구원으로 로그인');
    setClientSessionScope({ sessionGeneration: 2, principalUid: 'uid-1', householdId: 'household-1',
      memberId: 'system-administrator', accessMode: 'administrator-readonly' });
    await expect(getHousehold('household-1')).rejects.toThrow('가구원으로 로그인');
  });

  it('인접 월 사전 조회는 listener를 만들지 않는 일회성 조회다', async () => {
    mockOneTimeRead.mockResolvedValue({
      docs: [{
        id: 'august-expense',
        data: () => ({
          householdId: 'household-1',
          date: '2026-08-01',
          time: '10:00',
          merchant: '8월 거래',
          amount: 2_000,
          category: 'etc',
        }),
      }, {
        id: 'deleted',
        data: () => ({ lifecycleState: 'deleted' }),
      }, {
        id: 'replaced',
        data: () => ({ lifecycleState: 'superseded' }),
      }],
    });

    await expect(
      readMonthlyTransactionsForPrefetch(2026, 8)
    ).resolves.toEqual([
      expect.objectContaining({
        id: 'august-expense',
        date: '2026-08-01',
      }),
    ]);

    expect(mockOneTimeRead).toHaveBeenCalledTimes(1);
    expect(mockOneTimeRead.mock.calls[0][0]).toContain('households/household-1/ledgerTransactions');
    expect(mockGetDocsFromServer).not.toHaveBeenCalled();
    expect(mockOnSnapshot).not.toHaveBeenCalled();
    expect(mockWhere).toHaveBeenCalledWith('householdId', '==', 'household-1');
    expect(mockWhere).toHaveBeenCalledWith('accountingDate', '>=', '2026-08-01');
    expect(mockWhere).toHaveBeenCalledWith('accountingDate', '<=', '2026-08-31');
  });

  function catalogData(version = 1, defaultCategoryId: string | null = null) {
    return { schemaVersion: 1, householdId: 'household-1', catalogVersion: version, defaultCategoryId,
      categories: [{ categoryId: 'food', name: '최신', color: '#123456', budgetInWon: null, sortOrder: 0, version: 3, state: 'active' }] };
  }

  it('카테고리는 단일 catalog의 서버 snapshot부터 stable ID와 개별 버전을 방출한다', () => {
    const callback = jest.fn();
    subscribeToCategoryCatalog('household-1', callback);
    const { options, next } = listenerArguments();
    expect(options).toEqual({ includeMetadataChanges: true });
    next({ metadata: { fromCache: true }, data: () => catalogData() });
    expect(callback).not.toHaveBeenCalled();
    next({ metadata: { fromCache: false }, data: () => catalogData(1, 'food') });
    expect(callback).toHaveBeenLastCalledWith({ catalogVersion: 1, defaultCategoryId: 'food', categories: [
      expect.objectContaining({ id: 'food', key: 'food', label: '최신', aggregateVersion: 3, isDefault: true }),
    ] });
  });

  it('카테고리 카탈로그 버전은 목록과 같은 문서의 서버 변경을 구독하고 해제한다', () => {
    const callback = jest.fn();
    const unsubscribe = jest.fn();
    mockOnSnapshot.mockReturnValue(unsubscribe);
    const dispose = subscribeToCategoryCatalog('household-1', callback);
    const { options, next } = listenerArguments();
    expect(mockOnSnapshot.mock.calls[0][0]).toEqual({ kind: 'document',
      segments: [{ kind: 'db' }, 'households', 'household-1', 'categoryCatalog', 'current'] });
    expect(options).toEqual({ includeMetadataChanges: true });
    next({ metadata: { fromCache: true }, data: () => catalogData(6) });
    expect(callback).not.toHaveBeenCalled();
    next({ metadata: { fromCache: false }, data: () => catalogData(7, 'food') });
    next({ metadata: { fromCache: true }, data: () => catalogData(6) });
    next({ metadata: { fromCache: false }, data: () => catalogData(8) });
    expect(callback.mock.calls.map(([catalog]) => [catalog.catalogVersion, catalog.defaultCategoryId])).toEqual([[7, 'food'], [8, undefined]]);
    expect(mockGetDocFromServer).not.toHaveBeenCalled();
    expect(mockGetDocsFromServer).not.toHaveBeenCalled();
    dispose();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('아직 생성되지 않은 catalog는 서버 저장소와 같은 빈 상태와 버전 0을 사용한다', () => {
    const callback = jest.fn();
    subscribeToCategoryCatalog('household-1', callback);
    listenerArguments().next({ metadata: { fromCache: false }, data: () => undefined });
    expect(callback).toHaveBeenCalledWith({ categories: [], catalogVersion: 0 });
  });

  it('카테고리 카탈로그 권한 오류를 버전 0으로 위장하지 않고 호출자에게 전달한다', () => {
    const callback = jest.fn();
    const onError = jest.fn();
    const denied = Object.assign(new Error('permission denied'), { code: 'permission-denied' });
    subscribeToCategoryCatalog('household-1', callback, onError);
    listenerArguments().error(denied);
    expect(onError).toHaveBeenCalledWith(denied);
    expect(callback).not.toHaveBeenCalled();
  });

  it('손상된 카탈로그 버전은 순서 변경에 전달하지 않는다', () => {
    const callback = jest.fn();
    const onError = jest.fn();
    subscribeToCategoryCatalog('household-1', callback, onError);
    listenerArguments().next({ metadata: { fromCache: false }, data: () => ({ catalogVersion: -1 }) });
    expect(callback).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(expect.any(Error));
  });
});
