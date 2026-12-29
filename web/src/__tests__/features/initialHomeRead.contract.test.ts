const mockRead = jest.fn();
const mockListen = jest.fn();
const mockHome = jest.fn();
jest.mock('@/composition/webQueryRuntime', () => ({
  getHouseholdQueryClient: () => ({ execute: mockHome }),
}));
jest.mock('@/platform/read-model/firestoreReadModel', () => ({
  db: {}, doc: (...path: unknown[]) => path, collection: (...path: unknown[]) => path,
  query: (...parts: unknown[]) => parts, where: (...parts: unknown[]) => parts,
  onSnapshot: (...args: unknown[]) => mockListen(...args),
  onDocumentSnapshot: (...args: unknown[]) => mockListen(...args),
  timestampToDate: () => undefined,
}));
jest.mock('@/platform/read-model/firestoreServerReadModel', () => ({
  db: {}, doc: (...path: unknown[]) => path, collection: (...path: unknown[]) => path,
  query: (...parts: unknown[]) => parts, where: (...parts: unknown[]) => parts,
  getDocFromServer: (...args: unknown[]) => mockRead(...args),
  getDocsFromServer: (...args: unknown[]) => mockRead(...args),
}));
jest.mock('@/lib/utils/platform', () => ({ Platform: { isIOSPWA: jest.fn(() => true) } }));
jest.mock('@/platform/android-host/androidHostBridge', () => ({ isAndroidHostAvailable: jest.fn(() => false) }));

const identity = { sessionGeneration: 1, householdId: 'house-1', memberId: 'member-1', principalUid: 'user-1', accessMode: 'member' as const };
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
function setup() {
  const session = require('@/composition/clientSessionScope') as typeof import('@/composition/clientSessionScope');
  session.setClientSessionScope(identity);
  const diagnostics = require('@/platform/performance/clientStartupDiagnostics') as typeof import('@/platform/performance/clientStartupDiagnostics');
  diagnostics.startClientStartupDiagnostics();
  const source = require('@/platform/read-model/initialHomeRead') as typeof import('@/platform/read-model/initialHomeRead');
  return { session, diagnostics, ...source, scope: session.requireClientSessionScope() };
}
function rows(amount: number, version = 1, fromCache = false) {
  const document = { id: 'row-1', data: () => ({ householdId: identity.householdId, date: '2026-10-04',
    time: '09:00', amount, merchant: '상점', categoryId: 'etc', aggregateVersion: version, lifecycleState: 'active' }) };
  return { metadata: { fromCache }, docs: [document], docChanges: () => [{ type: 'modified', doc: document }] };
}

describe.each(['iPhone', 'Android'] as const)('[T-WEBVIEW-004][T-SYS-008][AND-012] %s 첫 홈 서버 조회 전환', runtime => {
  beforeEach(() => {
    jest.resetModules(); jest.useFakeTimers();
    mockRead.mockReset(); mockListen.mockReset().mockReturnValue(jest.fn());
    mockHome.mockReset();
    const platform = require('@/lib/utils/platform') as typeof import('@/lib/utils/platform');
    const bridge = require('@/platform/android-host/androidHostBridge') as typeof import('@/platform/android-host/androidHostBridge');
    jest.mocked(platform.Platform.isIOSPWA).mockReturnValue(runtime === 'iPhone');
    jest.mocked(bridge.isAndroidHostAvailable).mockReturnValue(runtime === 'Android');
    window.history.replaceState(null, '', '/');
  });
  afterEach(() => {
    const diagnostics = require('@/platform/performance/clientStartupDiagnostics') as typeof import('@/platform/performance/clientStartupDiagnostics');
    diagnostics.completeClientStartupDiagnostics();
    jest.useRealTimers();
  });

  it.each([0, 5001])('보호 가구 인접 월을 한 번 조회하고 %dms 뒤 첫 구독에서만 유효한 대조 자료를 쓴다', async delay => {
    const { scope, diagnostics } = setup();
    diagnostics.completeClientStartupDiagnostics();
    require('@/platform/read-model/protectedHome').setHomeProtectionHint(scope, true);
    const ledger = require('@/lib/expenseService') as typeof import('@/lib/expenseService');
    const transactions = [{ id: 'row-1', digest: 'a'.repeat(64), data: {
      ...rows(2750).docs[0].data(), accountingDate: '2026-10-04', amountInWon: 2750,
    } }];
    mockHome.mockResolvedValue({ kind: 'ready', transactions, scanned: 1, nextAfterId: null, nextAfterDate: null });
    const prefetched = await ledger.readMonthlyTransactionsForPrefetch(2026, 10);
    expect(mockHome).toHaveBeenCalledWith('ledger.get-range-page.v1',
      { startDate: '2026-10-01', endDate: '2026-10-31', transactionType: 'all' }, { householdId: scope.householdId });
    expect(prefetched).toEqual([expect.objectContaining({ id: 'row-1', amount: 2750 })]);
    jest.advanceTimersByTime(delay);
    for (const expected of [delay === 0 ? transactions : 'server-first', 'server-first']) {
      const stop = ledger.subscribeToMonthlyTransactions(2026, 10, jest.fn(), { prefetched });
      await flush();
      expect(mockListen.mock.calls.at(-1)?.[4]).toEqual(expected);
      stop();
    }
    expect(mockRead).not.toHaveBeenCalled();
    expect(mockHome).toHaveBeenCalledTimes(1);
  });

  it('[T-BAL-004][BAL-004] 보호 가구는 잔액 없이 월 거래와 분류를 함께 요청하고 홈 설정만 별도로 읽는다', async () => {
    jest.setSystemTime(new Date('2026-09-30T15:15:00Z'));
    const { scope } = setup();
    require('@/platform/read-model/protectedHome').setHomeProtectionHint(scope, Promise.resolve(true));
    const ledger = require('@/lib/expenseService') as typeof import('@/lib/expenseService');
    const catalog = require('@/features/category-budget/application/categoryCatalog') as typeof import('@/features/category-budget/application/categoryCatalog');
    const { subscribeToHomePreferencesDocument } = require('@/platform/read-model/homePreferencesReadModel') as typeof import('@/platform/read-model/homePreferencesReadModel');
    const items = jest.fn(), categories = jest.fn(), preferences = jest.fn();
    mockRead.mockResolvedValue({ data: () => ({ left: 'MONTHLY_EXPENSE' }) });
    mockHome.mockResolvedValue({
      kind: 'ready', month: '2026-10',
      transactions: [{ id: 'row-1', digest: 'a'.repeat(64), data: { ...rows(2750).docs[0].data(), accountingDate: '2026-10-04' } }],
      catalog: { schemaVersion: 1, householdId: scope.householdId, catalogVersion: 3, defaultCategoryId: 'etc',
        categories: [{ categoryId: 'etc', name: '기타', color: '#445566', version: 3, sortOrder: 0, budgetInWon: null, state: 'active' }] },
    });
    const stops = [ledger.subscribeToMonthlyTransactions(2026, 10, items),
      catalog.subscribeToCategoryCatalog(scope.householdId, categories), subscribeToHomePreferencesDocument(scope.householdId, preferences)];
    await flush();
    expect(mockHome).toHaveBeenCalledTimes(1);
    expect(mockHome).toHaveBeenCalledWith('ledger.get-home-month.v1', { month: '2026-10' }, { householdId: scope.householdId });
    expect(mockRead).toHaveBeenCalledTimes(1);
    expect(items).toHaveBeenLastCalledWith([expect.objectContaining({ amount: 2750 })]);
    expect(categories).toHaveBeenCalledWith(expect.objectContaining({ catalogVersion: 3 }));
    expect(preferences).toHaveBeenCalledWith({ left: 'MONTHLY_EXPENSE' });
    expect(mockRead).toHaveBeenCalledWith([{}, 'households', scope.householdId, 'homePreferences', 'home']);
    expect(mockListen).toHaveBeenCalledTimes(3);
    expect(mockListen.mock.calls.map(([ref]) => ref).flat(Infinity)).not.toContain('localCurrencyBalances');
    stops.forEach(stop => stop());
  });

  it('기기 가구의 원장·분류는 같은 세션으로 첫 조회를 시작하고 홈 설정은 독립적으로 받는다', async () => {
    const { scope } = setup();
    const { deviceBindings } = require('@/platform/privacy/deviceBinding') as typeof import('@/platform/privacy/deviceBinding');
    deviceBindings.set(scope, { key: {} as CryptoKey, publicKey: 'unused', keyId: 'unused' });
    const ledger = require('@/lib/expenseService') as typeof import('@/lib/expenseService');
    const catalog = require('@/features/category-budget/application/categoryCatalog') as typeof import('@/features/category-budget/application/categoryCatalog');
    const { subscribeToHomePreferencesDocument } = require('@/platform/read-model/homePreferencesReadModel') as typeof import('@/platform/read-model/homePreferencesReadModel');
    const delayed = deferred<unknown>(), preferences = jest.fn();
    mockRead.mockImplementation((ref, session) => session ? delayed.promise : Promise.resolve({ data: () => ({ left: 'MONTHLY_EXPENSE' }) }));
    const stops = [ledger.subscribeToMonthlyTransactions(2026, 10, jest.fn()),
      catalog.subscribeToCategoryCatalog(scope.householdId, jest.fn()), subscribeToHomePreferencesDocument(scope.householdId, preferences)];
    await flush();
    expect(mockRead.mock.calls.filter(([, session]) => session === scope)).toHaveLength(2);
    expect(preferences).toHaveBeenCalledWith({ left: 'MONTHLY_EXPENSE' });
    expect(mockHome).not.toHaveBeenCalled();
    stops.forEach(stop => stop());
    delayed.resolve(undefined);
  });

  it.each(['plain', 'fallback', 'invalid', 'logout'] as const)('%s일 때 보호 가구 월 응답을 잘못 표시하지 않는다', async mode => {
    const value = setup(), pending = deferred<unknown>();
    require('@/platform/read-model/protectedHome').setHomeProtectionHint(value.scope, mode !== 'plain');
    mockHome.mockReturnValue(pending.promise);
    const read = jest.fn(async home => home ?? '기존 조회'), publish = jest.fn(), listen = jest.fn(() => jest.fn());
    const stop = value.subscribeWithInitialHomeRead({ source: 'ledger', scope: value.scope, read, publish, listen });
    await flush();
    if (mode === 'logout') value.session.clearClientSessionScope();
    pending.resolve(mode === 'fallback' ? { kind: 'fallback' } : { kind: 'ready', month: '1999-01' });
    await flush();
    expect(mockHome).toHaveBeenCalledTimes(mode === 'plain' ? 0 : 1);
    if (mode === 'invalid' || mode === 'logout') {
      expect(read).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
    } else expect(publish).toHaveBeenCalledWith('기존 조회');
    expect(listen).toHaveBeenCalledTimes(mode === 'logout' ? 0 : 1);
    stop();
  });

  it('이전 캐시의 보호 여부 확인이 지연되면 기존 조회로 진행하고 늦은 결과로 재요청하지 않는다', async () => {
    const value = setup(), hint = deferred<boolean>();
    require('@/platform/read-model/protectedHome').setHomeProtectionHint(value.scope, hint.promise);
    const read = jest.fn(async () => '기존 조회'), publish = jest.fn(), listen = jest.fn(() => jest.fn());
    const stop = value.subscribeWithInitialHomeRead({ source: 'ledger', scope: value.scope, read, publish, listen });
    await flush();
    jest.advanceTimersByTime(400);
    await flush();
    expect(publish).toHaveBeenCalledWith('기존 조회');
    hint.resolve(true);
    await flush();
    expect(mockHome).not.toHaveBeenCalled();
    expect(listen).toHaveBeenCalledTimes(1);
    stop();
  });

  it('일반 브라우저에서는 초기 Lite 조회 없이 기존 구독을 즉시 시작한다', () => {
    const value = setup();
    const platform = require('@/lib/utils/platform') as typeof import('@/lib/utils/platform');
    const bridge = require('@/platform/android-host/androidHostBridge') as typeof import('@/platform/android-host/androidHostBridge');
    jest.mocked(platform.Platform.isIOSPWA).mockReturnValue(false);
    jest.mocked(bridge.isAndroidHostAvailable).mockReturnValue(false);
    expect(value.diagnostics.isClientStartupInProgress()).toBe(true);
    const read = jest.fn(), listen = jest.fn(() => jest.fn());
    value.subscribeWithInitialHomeRead({ source: 'ledger', scope: value.scope, read, publish: jest.fn(), listen })();
    expect(read).not.toHaveBeenCalled();
    expect(listen).toHaveBeenCalledTimes(1);
  });

  it('홈 이외 화면에서는 진단 중이어도 기존 구독을 즉시 시작한다', () => {
    const value = setup();
    window.history.replaceState(null, '', '/assets');
    const read = jest.fn(), listen = jest.fn(() => jest.fn());
    value.subscribeWithInitialHomeRead({ source: 'ledger', scope: value.scope, read, publish: jest.fn(), listen })();
    expect(read).not.toHaveBeenCalled(); expect(listen).toHaveBeenCalledTimes(1);
  });

  it('서버 응답을 표시한 뒤에만 구독을 시작하고 문서당 같은 원본을 재조회하지 않는다', async () => {
    const value = setup(), pending = deferred<number>(); const events: string[] = [];
    const read = jest.fn(() => pending.promise), stop = jest.fn();
    const options = { source: 'ledger' as const, scope: value.scope, read,
      publish: () => events.push('publish'), listen: () => { events.push('listen'); return stop; } };
    const cancel = value.subscribeWithInitialHomeRead(options);
    await flush(); expect(events).toEqual([]);
    pending.resolve(1); await flush(); expect(events).toEqual(['publish', 'listen']);
    cancel(); expect(stop).toHaveBeenCalledTimes(1);
    value.subscribeWithInitialHomeRead(options)();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it.each([1230, 2500, 5000])('%dms 정상 응답도 먼저 표시하고 그 뒤에만 구독한다', async delayMs => {
    const value = setup(), pending = deferred<number>(), events: string[] = [];
    const cancel = value.subscribeWithInitialHomeRead({ source: 'ledger', scope: value.scope,
      read: () => pending.promise, publish: () => events.push('publish'),
      listen: () => { events.push('listen'); return jest.fn(); } });
    await flush();
    jest.advanceTimersByTime(delayMs);
    expect(events).toEqual([]);
    pending.resolve(123); await flush();
    expect(events).toEqual(['publish', 'listen']);
    const timings = value.diagnostics.completeClientStartupDiagnostics()?.timingsMs;
    expect(timings?.ledgerInitialReadCompleted).toBe(delayMs);
    expect(timings?.ledgerInitialReadReceived).toBe(delayMs);
    expect(timings).not.toHaveProperty('ledgerInitialReadFallback');
    cancel();
  });

  it('무응답 자체로 개별 구독을 열지 않으며 취소 뒤 응답은 무시한다', async () => {
    const value = setup(), pending = deferred<number>(), publish = jest.fn(), listen = jest.fn(() => jest.fn());
    const cancel = value.subscribeWithInitialHomeRead({ source: 'ledger', scope: value.scope,
      read: () => pending.promise, publish, listen });
    await flush();
    jest.advanceTimersByTime(20000);
    expect(listen).not.toHaveBeenCalled();
    expect(value.diagnostics.completeClientStartupDiagnostics()?.timingsMs).not.toHaveProperty('ledgerInitialReadFallback');
    cancel();
    pending.resolve(123); await flush();
    expect(publish).not.toHaveBeenCalled();
    expect(listen).not.toHaveBeenCalled();
  });

  it.each(['failure', 'decode'] as const)('%s이면 기존 구독으로 한 번 복귀한다', async kind => {
    const value = setup(), pending = deferred<number>(), publish = jest.fn(), listen = jest.fn(() => jest.fn());
    if (kind === 'decode') publish.mockImplementation(() => { throw new Error('invalid'); });
    const cancel = value.subscribeWithInitialHomeRead({ source: 'ledger', scope: value.scope,
      read: () => pending.promise, publish, listen });
    await flush();
    if (kind === 'failure') pending.reject(new Error('unavailable'));
    else pending.resolve(1);
    await flush(); expect(listen).toHaveBeenCalledTimes(1);
    expect(listen.mock.calls[0]).not.toContain(1);
    pending.resolve(2); await flush();
    expect(publish).toHaveBeenCalledTimes(kind === 'decode' ? 1 : 0);
    expect(value.diagnostics.completeClientStartupDiagnostics()?.timingsMs).toHaveProperty('ledgerInitialReadFallback');
    cancel();
  });

  it.each(['cancel', 'session'] as const)('%s 이후 결과는 표시·구독을 만들지 않는다', async kind => {
    const value = setup(), pending = deferred<number>(), publish = jest.fn(), listen = jest.fn(() => jest.fn());
    const cancel = value.subscribeWithInitialHomeRead({ source: 'ledger', scope: value.scope,
      read: () => pending.promise, publish, listen });
    await flush();
    if (kind === 'cancel') cancel(); else value.session.setClientSessionScope({ ...identity, sessionGeneration: 2 });
    pending.resolve(1); await flush(); jest.runOnlyPendingTimers();
    expect(publish).not.toHaveBeenCalled(); expect(listen).not.toHaveBeenCalled(); cancel();
    expect(value.diagnostics.completeClientStartupDiagnostics()?.timingsMs).not.toHaveProperty('ledgerInitialReadCompleted');
  });

  it.each(['ledger', 'categories', 'currencyPreferences'] as const)('%s의 늦은 실패 시각을 기록하고 표시·구독을 중복하지 않는다', async source => {
    const value = setup(), pending = deferred<number>(), publish = jest.fn(), listen = jest.fn(() => jest.fn());
    const cancel = value.subscribeWithInitialHomeRead({ source, scope: value.scope,
      read: () => pending.promise, publish, listen });
    await flush(); jest.advanceTimersByTime(5000);
    expect(listen).not.toHaveBeenCalled();
    pending.reject(new Error('private error never logged')); await flush();
    const timings = value.diagnostics.completeClientStartupDiagnostics()?.timingsMs;
    expect(timings).toHaveProperty(source + 'InitialReadFailed', 5000);
    expect(timings).toHaveProperty(source + 'InitialReadFallback', 5000);
    expect(timings).not.toHaveProperty(source + 'InitialReadReceived');
    expect(publish).not.toHaveBeenCalled(); expect(listen).toHaveBeenCalledTimes(1);
    cancel();
  });

  it('첫 표시 이후 완료는 이미 동결한 진단에 추가하지 않는다', async () => {
    const value = setup(), pending = deferred<number>();
    const cancel = value.subscribeWithInitialHomeRead({ source: 'ledger', scope: value.scope,
      read: () => pending.promise, publish: jest.fn(), listen: () => jest.fn() });
    await flush(); jest.advanceTimersByTime(5000);
    const frozen = value.diagnostics.completeClientStartupDiagnostics();
    pending.resolve(1); await flush();
    expect(value.diagnostics.completeClientStartupDiagnostics()).toEqual(frozen);
    expect(frozen?.timingsMs).not.toHaveProperty('ledgerInitialReadCompleted');
    cancel();
  });

  it('시작 진단이 끝난 화면에서는 추가 조회 없이 바로 구독한다', () => {
    const value = setup(); value.diagnostics.completeClientStartupDiagnostics();
    const read = jest.fn(), listen = jest.fn(() => jest.fn());
    value.subscribeWithInitialHomeRead({ source: 'ledger', scope: value.scope, read, publish: jest.fn(), listen })();
    expect(read).not.toHaveBeenCalled(); expect(listen).toHaveBeenCalledTimes(1);
  });

  it('실제 원장 projection은 Lite 뒤 오래된 watch cache를 무시하고 수정·삭제·rollback을 유지한다', async () => {
    setup(); const initial = rows(100); mockRead.mockResolvedValue(initial);
    const ledger = require('@/lib/expenseService') as typeof import('@/lib/expenseService');
    const { ledgerOptimisticProjection: projection } = require('@/features/ledger/application/ledgerOptimisticProjection') as typeof import('@/features/ledger/application/ledgerOptimisticProjection');
    const callback = jest.fn(); const stop = ledger.subscribeToMonthlyTransactions(2026, 10, callback);
    await flush(); expect(callback).toHaveBeenLastCalledWith([expect.objectContaining({ amount: 100 })]);
    expect(mockListen.mock.calls[0][4]).toBe(initial);
    const next = mockListen.mock.calls[0][2];
    const count = callback.mock.calls.length; next(rows(1, 0, true)); expect(callback).toHaveBeenCalledTimes(count);
    const update = projection.beginUpdate('row-1', { amount: 200 }, 'house-1');
    next(rows(100)); expect(callback).toHaveBeenLastCalledWith([expect.objectContaining({ amount: 200 })]);
    projection.rollback(update); expect(callback).toHaveBeenLastCalledWith([expect.objectContaining({ amount: 100 })]);
    next(rows(300, 2)); expect(callback).toHaveBeenLastCalledWith([expect.objectContaining({ amount: 300 })]);
    const deletion = projection.beginDelete('row-1', 'house-1');
    expect(callback).toHaveBeenLastCalledWith([]);
    projection.rollback(deletion); expect(callback).toHaveBeenLastCalledWith([expect.objectContaining({ amount: 300 })]);
    next({ metadata: { fromCache: false }, docs: [], docChanges: () => [{ type: 'removed', doc: rows(300).docs[0] }] });
    expect(callback).toHaveBeenLastCalledWith([]); stop();
  });

  it('여러 홈 설정 구독자는 하나의 조회·구독을 공유하고 마지막 해제 때 종료한다', async () => {
    setup(); mockRead.mockResolvedValue({ data: () => ({ left: 'YEARLY_EXPENSE' }) });
    const { subscribeToHomePreferencesDocument: subscribe } = require('@/platform/read-model/homePreferencesReadModel') as typeof import('@/platform/read-model/homePreferencesReadModel');
    const a = jest.fn(), b = jest.fn(); const stopA = subscribe('house-1', a), stopB = subscribe('house-1', b);
    await flush(); expect(mockRead).toHaveBeenCalledTimes(1); expect(mockListen).toHaveBeenCalledTimes(1);
    expect(a).toHaveBeenLastCalledWith({ left: 'YEARLY_EXPENSE' });
    expect(b).toHaveBeenLastCalledWith(a.mock.calls.at(-1)![0]);
    const next = mockListen.mock.calls[0][2], unsubscribe = mockListen.mock.results[0].value;
    next({ metadata: { fromCache: true }, data: () => ({ left: 'MONTHLY_EXPENSE' }) });
    expect(a).toHaveBeenCalledTimes(1);
    stopA(); expect(unsubscribe).not.toHaveBeenCalled();
    next({ metadata: { fromCache: false }, data: () => undefined });
    expect(b).toHaveBeenLastCalledWith(undefined); expect(a).toHaveBeenCalledTimes(1);
    stopB(); expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('공유 구독 실패 뒤 같은 scope의 재연결은 남은 observer도 복구하고 종료된 구독의 늦은 응답을 무시한다', async () => {
    setup(); mockRead.mockResolvedValue({ data: () => ({ aggregateVersion: 1 }) });
    const { subscribeToHomePreferencesDocument: subscribe } = require('@/platform/read-model/homePreferencesReadModel') as typeof import('@/platform/read-model/homePreferencesReadModel');
    const a = jest.fn(), b = jest.fn(), failure = jest.fn();
    const stopA = subscribe('house-1', a, failure), stopB = subscribe('house-1', b);
    await flush();
    const old = mockListen.mock.calls[0], oldStop = mockListen.mock.results[0].value;
    old[3](new Error('permission-denied')); expect(failure).toHaveBeenCalledTimes(1);
    stopB();
    const stopNewB = subscribe('house-1', b);
    expect(oldStop).toHaveBeenCalledTimes(1);
    expect(mockListen).toHaveBeenCalledTimes(2); expect(mockRead).toHaveBeenCalledTimes(1);
    mockListen.mock.calls[1][2]({ metadata: { fromCache: false }, data: () => ({ aggregateVersion: 2 }) });
    expect(a).toHaveBeenLastCalledWith({ aggregateVersion: 2 });
    expect(b).toHaveBeenLastCalledWith({ aggregateVersion: 2 });
    const count = a.mock.calls.length;
    old[2]({ metadata: { fromCache: false }, data: () => ({ aggregateVersion: 1 }) });
    old[3](new Error('late'));
    expect(a).toHaveBeenCalledTimes(count); expect(failure).toHaveBeenCalledTimes(1);
    stopA(); stopNewB();
  });
});
