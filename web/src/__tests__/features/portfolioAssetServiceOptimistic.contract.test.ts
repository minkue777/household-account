import { portfolioReplies, replySource, resetReplySources } from '../../../test-support/portfolioCommandReplies';
import { portfolioCommands } from '@/features/portfolio/application/portfolioCommands';
import {
  cryptoHoldingOptimisticProjection,
  portfolioOptimisticProjection,
  stockHoldingOptimisticProjection,
} from '@/features/portfolio/application/portfolioOptimisticProjection';
import {
  addAsset,
  addCryptoHolding,
  addStockHolding,
  deleteStockHolding,
  type PositionCreateAttempt,
  updateAsset,
  updateAssetOrders,
  updateStockHolding,
} from '@/lib/assetService';
import { refreshAllMarketValues } from '@/features/portfolio/application/marketRefresh';
import type { Asset, StockHolding } from '@/types/asset';
import { resetClientOptimisticProjections } from '@/composition/resetClientOptimisticProjections';

import { clearClientSessionScope, setClientSessionScope } from '@/composition/clientSessionScope';

jest.mock('@/features/portfolio/application/portfolioCommands', () => ({
  portfolioCommands: {
    createAsset: jest.fn(),
    updateAsset: jest.fn(),
    deleteAsset: jest.fn(),
    reorderAssets: jest.fn(),
    addPosition: jest.fn(),
    updatePosition: jest.fn(),
    deletePosition: jest.fn(),
    refreshMarketValues: jest.fn(),
  },
}));

const mockedCommands = portfolioCommands as jest.Mocked<typeof portfolioCommands>;

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function asset(overrides: Partial<Asset> = {}): Asset {
  return replySource({
    id: 'asset-1',
    aggregateVersion: 3,
    householdId: 'house-1',
    name: '예금',
    type: 'savings',
    ownerRef: { kind: 'household' },
    memo: '',
    currentBalance: 1_000_000,
    currency: 'KRW',
    isActive: true,
    order: 0,
    createdAt: new Date('2026-07-01T00:00:00Z'),
    updatedAt: new Date('2026-07-01T00:00:00Z'),
    ...overrides,
  });
}

function holding(overrides: Partial<StockHolding> = {}): StockHolding {
  if (!portfolioOptimisticProjection.current(overrides.assetId ?? 'asset-1')) {
    const parents = portfolioOptimisticProjection.subscribe(() => {}, 'house-1');
    parents.publish([asset({ id: overrides.assetId ?? 'asset-1', type: 'stock' })], 'server');
  }
  return replySource({
    id: 'position-1',
    aggregateVersion: 5,
    assetId: 'asset-1',
    householdId: 'house-1',
    holdingType: 'stock',
    instrumentType: 'stock',
    priceScale: 1,
    stockCode: '005930',
    stockName: '삼성전자',
    market: 'KRX',
    quantity: 10,
    createdAt: new Date('2026-07-01T00:00:00Z'),
    updatedAt: new Date('2026-07-01T00:00:00Z'),
    ...overrides,
  });
}

describe('portfolio asset service optimistic contract', () => {
  beforeEach(() => {
    setClientSessionScope({ householdId: 'house-1', memberId: 'member-1', sessionGeneration: 1, principalUid: 'uid' });
    resetReplySources();
    jest.clearAllMocks();
    resetClientOptimisticProjections();
  });

  afterEach(() => {
    clearClientSessionScope();
    resetClientOptimisticProjections();
  });

  test('자산 수정은 원격 command 완료 전 반영하고 read model의 버전을 expectedVersion으로 보낸다', async () => {
    const rendered: Asset[][] = [];
    const subscription = portfolioOptimisticProjection.subscribe(
      (items) => rendered.push(items),
      'house-1'
    );
    subscription.publish([asset()], 'server');
    const command = deferred<void>();
    mockedCommands.updateAsset.mockImplementation((...args) => { const reply = portfolioReplies.updateAsset(...args); return command.promise.then(() => reply); });

    const pending = updateAsset('asset-1', { memo: '즉시 반영' }, 3);

    expect(rendered.at(-1)?.[0].memo).toBe('즉시 반영');
    expect(mockedCommands.updateAsset).toHaveBeenCalledWith(
      'house-1',
      'asset-1',
      { memo: '즉시 반영' },
      3
    );

    command.resolve();
    await pending;
  });

  test('첫 저장이 진행 중이어도 다시 연 화면의 수정은 다음 버전으로 직렬 저장한다', async () => {
    const rendered: Asset[][] = [];
    const subscription = portfolioOptimisticProjection.subscribe(
      (items) => rendered.push(items),
      'house-1'
    );
    subscription.publish([asset({ aggregateVersion: 3 })], 'server');
    const firstCommand = deferred<void>();
    mockedCommands.updateAsset.mockImplementationOnce((...args) => { const reply = portfolioReplies.updateAsset(...args); return firstCommand.promise.then(() => reply); });

    const firstPending = updateAsset('asset-1', { memo: '임시 메모' }, 3);
    const reopenedAsset = rendered.at(-1)?.[0];

    expect(reopenedAsset).toMatchObject({
      aggregateVersion: 4,
      memo: '임시 메모',
    });

    const secondCommand = deferred<void>();
    mockedCommands.updateAsset.mockImplementationOnce((...args) => { const reply = portfolioReplies.updateAsset(...args); return secondCommand.promise.then(() => reply); });
    const secondPending = updateAsset(
      'asset-1',
      { memo: '', currentBalance: 1_000_002 },
      reopenedAsset!.aggregateVersion
    );

    expect(rendered.at(-1)?.[0]).toMatchObject({
      aggregateVersion: 5,
      memo: '',
      currentBalance: 1_000_002,
    });
    expect(mockedCommands.updateAsset).toHaveBeenCalledTimes(1);

    firstCommand.resolve();
    await firstPending;
    await Promise.resolve();

    expect(mockedCommands.updateAsset).toHaveBeenNthCalledWith(
      2,
      'house-1',
      'asset-1',
      { memo: '', currentBalance: 1_000_002 },
      4
    );

    secondCommand.resolve();
    await secondPending;
  });

  test('선행 자산 수정이 실패하면 대기 중인 후속 수정은 서버에 보내지 않고 모두 되돌린다', async () => {
    const rendered: Asset[][] = [];
    const subscription = portfolioOptimisticProjection.subscribe(
      (items) => rendered.push(items),
      'house-1'
    );
    subscription.publish([asset({ aggregateVersion: 3 })], 'server');
    const firstCommand = deferred<void>();
    mockedCommands.updateAsset.mockImplementationOnce((...args) => { const reply = portfolioReplies.updateAsset(...args); return firstCommand.promise.then(() => reply); });

    const firstPending = updateAsset('asset-1', { memo: '실패할 메모' }, 3);
    const secondPending = updateAsset(
      'asset-1',
      { currentBalance: 1_000_002 },
      4
    );

    expect(rendered.at(-1)?.[0]).toMatchObject({
      aggregateVersion: 5,
      memo: '실패할 메모',
      currentBalance: 1_000_002,
    });
    expect(mockedCommands.updateAsset).toHaveBeenCalledTimes(1);

    firstCommand.reject(new Error('ASSET_VERSION_MISMATCH'));
    await expect(firstPending).rejects.toThrow('ASSET_VERSION_MISMATCH');
    await expect(secondPending).rejects.toThrow('ASSET_VERSION_MISMATCH');

    expect(mockedCommands.updateAsset).toHaveBeenCalledTimes(1);
    expect(rendered.at(-1)?.[0]).toMatchObject({
      aggregateVersion: 3,
      currentBalance: 1_000_000,
    });
    expect(rendered.at(-1)?.[0].memo).toBe('');
  });

  test('첫 수정 전에 열린 stale 화면도 겹치지 않는 필드는 선행 수정 뒤 안전하게 이어 붙인다', async () => {
    const rendered: Asset[][] = [];
    const subscription = portfolioOptimisticProjection.subscribe(
      (items) => rendered.push(items),
      'house-1'
    );
    subscription.publish([asset({ aggregateVersion: 3 })], 'server');
    const firstCommand = deferred<void>();
    const secondCommand = deferred<void>();
    mockedCommands.updateAsset
      .mockImplementationOnce((...args) => { const reply = portfolioReplies.updateAsset(...args); return firstCommand.promise.then(() => reply); })
      .mockImplementationOnce((...args) => { const reply = portfolioReplies.updateAsset(...args); return secondCommand.promise.then(() => reply); });

    const firstPending = updateAsset('asset-1', { memo: '최신 메모' }, 3);
    const secondPending = updateAsset(
      'asset-1',
      { currentBalance: 1_000_002 },
      3
    );

    expect(mockedCommands.updateAsset).toHaveBeenCalledTimes(1);
    expect(rendered.at(-1)?.[0]).toMatchObject({
      aggregateVersion: 5,
      memo: '최신 메모',
      currentBalance: 1_000_002,
    });

    firstCommand.resolve();
    await firstPending;
    await Promise.resolve();
    expect(mockedCommands.updateAsset).toHaveBeenLastCalledWith(
      'house-1',
      'asset-1',
      { currentBalance: 1_000_002 },
      4
    );
    secondCommand.resolve();
    await secondPending;
  });

  test('순서 변경 중인 자산 수정은 같은 FIFO에서 재정렬 뒤 전송한다', async () => {
    const rendered: Asset[][] = [];
    const subscription = portfolioOptimisticProjection.subscribe(
      (items) => rendered.push(items),
      'house-1'
    );
    subscription.publish([
      asset({ id: 'asset-1', name: '첫 자산', order: 0 }),
      asset({ id: 'asset-2', name: '둘째 자산', order: 1 }),
    ], 'server');
    const reorderCommand = deferred<void>();
    const updateCommand = deferred<void>();
    mockedCommands.reorderAssets.mockImplementationOnce((...args) => { const reply = portfolioReplies.reorderAssets(...args); return reorderCommand.promise.then(() => reply); });
    mockedCommands.updateAsset.mockImplementationOnce((...args) => { const reply = portfolioReplies.updateAsset(...args); return updateCommand.promise.then(() => reply); });

    const reorderPending = updateAssetOrders([
      { id: 'asset-2', order: 0 },
      { id: 'asset-1', order: 1 },
    ]);
    const reorderedAsset = rendered.at(-1)?.find(({ id }) => id === 'asset-1');

    const updatePending = updateAsset(
      'asset-1',
      { memo: '순서 변경과 겹친 수정' },
      reorderedAsset!.aggregateVersion
    );
    expect(mockedCommands.updateAsset).not.toHaveBeenCalled();

    reorderCommand.resolve();
    await reorderPending;
    await Promise.resolve();
    expect(mockedCommands.updateAsset).toHaveBeenCalledWith(
      'house-1',
      'asset-1',
      { memo: '순서 변경과 겹친 수정' },
      4
    );
    updateCommand.resolve();
    await updatePending;
  });

  test('session reset 뒤 같은 ID의 새 FIFO를 이전 요청 정리가 제거하지 않는다', async () => {
    const firstRendered: Asset[][] = [];
    const firstSubscription = portfolioOptimisticProjection.subscribe(
      (items) => firstRendered.push(items),
      'house-1'
    );
    firstSubscription.publish([asset({ aggregateVersion: 3 })], 'server');
    const oldFirstCommand = deferred<void>();
    const newFirstCommand = deferred<void>();
    const newSecondCommand = deferred<void>();
    mockedCommands.updateAsset
      .mockImplementationOnce((...args) => { const reply = portfolioReplies.updateAsset(...args); return oldFirstCommand.promise.then(() => reply); })
      .mockImplementationOnce((...args) => { const reply = portfolioReplies.updateAsset(...args); return newFirstCommand.promise.then(() => reply); })
      .mockImplementationOnce((...args) => { const reply = portfolioReplies.updateAsset(...args); return newSecondCommand.promise.then(() => reply); });

    const oldFirstPending = updateAsset('asset-1', { memo: '이전 session 1' }, 3);
    const oldSecondPending = updateAsset(
      'asset-1',
      { currentBalance: 1_000_001 },
      4
    );
    const oldSecondRejected = expect(oldSecondPending).rejects.toThrow(
      'CLIENT_SESSION_RESET'
    );

    resetClientOptimisticProjections();
    const newRendered: Asset[][] = [];
    const newSubscription = portfolioOptimisticProjection.subscribe(
      (items) => newRendered.push(items),
      'house-1'
    );
    newSubscription.publish([asset({ aggregateVersion: 3 })], 'server');
    const newFirstPending = updateAsset('asset-1', { memo: '새 session 1' }, 3);

    oldFirstCommand.resolve();
    await oldFirstPending;
    await oldSecondRejected;

    const reopenedAsset = newRendered.at(-1)?.[0];
    const newSecondPending = updateAsset(
      'asset-1',
      { currentBalance: 1_000_002 },
      reopenedAsset!.aggregateVersion
    );
    expect(mockedCommands.updateAsset).toHaveBeenCalledTimes(2);

    newFirstCommand.resolve();
    await newFirstPending;
    await Promise.resolve();
    expect(mockedCommands.updateAsset).toHaveBeenCalledTimes(3);
    expect(mockedCommands.updateAsset).toHaveBeenLastCalledWith(
      'house-1',
      'asset-1',
      { currentBalance: 1_000_002 },
      4
    );

    newSecondCommand.resolve();
    await newSecondPending;
  });

  test('자산 수정 command가 실패하면 즉시 반영한 값을 rollback한다', async () => {
    const rendered: Asset[][] = [];
    const subscription = portfolioOptimisticProjection.subscribe(
      (items) => rendered.push(items),
      'house-1'
    );
    subscription.publish([asset()], 'server');
    const command = deferred<void>();
    mockedCommands.updateAsset.mockImplementation((...args) => { const reply = portfolioReplies.updateAsset(...args); return command.promise.then(() => reply); });

    const pending = updateAsset('asset-1', { name: '실패할 이름' }, 3);
    expect(rendered.at(-1)?.[0].name).toBe('실패할 이름');

    command.reject(new Error('SERVER_FAILED'));
    await expect(pending).rejects.toThrow('SERVER_FAILED');
    expect(rendered.at(-1)?.[0].name).toBe('예금');
  });

  test('열린 편집 화면은 다른 변경의 최신 version을 빌리지 않고 자신이 읽은 version으로 충돌한다', async () => {
    const rendered: Asset[][] = [];
    const subscription = portfolioOptimisticProjection.subscribe(
      (items) => rendered.push(items),
      'house-1'
    );
    subscription.publish([asset()], 'server');

    const precedingMutation = portfolioOptimisticProjection.beginUpdate('asset-1', {
      name: '다른 사용자의 이름',
    });
    portfolioOptimisticProjection.commitUpdate(
      precedingMutation,
      asset({ aggregateVersion: 4, name: '다른 사용자의 이름' })
    );

    const command = deferred<void>();
    mockedCommands.updateAsset.mockImplementation((...args) => { const reply = portfolioReplies.updateAsset(...args); return command.promise.then(() => reply); });
    const pending = updateAsset('asset-1', { memo: '오래 열린 화면의 메모' }, 3);

    expect(mockedCommands.updateAsset).toHaveBeenCalledWith(
      'house-1',
      'asset-1',
      { memo: '오래 열린 화면의 메모' },
      3
    );
    expect(rendered.at(-1)?.[0]).toMatchObject({
      name: '다른 사용자의 이름',
      memo: '오래 열린 화면의 메모',
    });

    command.reject(new Error('ASSET_VERSION_MISMATCH'));
    await expect(pending).rejects.toThrow('ASSET_VERSION_MISMATCH');
    expect(rendered.at(-1)?.[0]).toMatchObject({
      aggregateVersion: 4,
      name: '다른 사용자의 이름',
    });
    expect(rendered.at(-1)?.[0].memo).toBe('');
  });

  test('자산·보유 항목 추가는 commandId로 예측한 ID를 같은 tick에 보여준다', async () => {
    const assets: Asset[][] = [];
    const holdings: StockHolding[][] = [];
    const assetSubscription = portfolioOptimisticProjection.subscribe(
      (items) => assets.push(items),
      'house-1'
    );
    const holdingSubscription = stockHoldingOptimisticProjection.subscribe(
      (items) => holdings.push(items),
      (item) => item.assetId.startsWith('asset-')
    );
    assetSubscription.publish([], 'server');
    holdingSubscription.publish([], 'server');
    mockedCommands.createAsset.mockImplementation(async (...args) => portfolioReplies.createAsset(...args));
    mockedCommands.addPosition.mockImplementation(async (...args) => portfolioReplies.addPosition(...args));

    const assetPending = addAsset({
      name: '새 자산',
      type: 'stock',
      currentBalance: 0,
      currency: 'KRW',
      isActive: true,
      order: 0,
    });
    expect(assets.at(-1)?.[0]).toMatchObject({ name: '새 자산', aggregateVersion: 1 });
    const assetId = await assetPending;

    const holdingPending = addStockHolding({
      assetId,
      stockCode: '005930',
      stockName: '삼성전자',
      market: 'KRX',
      quantity: 1,
    });
    expect(holdings.at(-1)?.[0]).toMatchObject({
      stockName: '삼성전자',
      aggregateVersion: 1,
    });
    await holdingPending;
  });

  test('전송 응답이 유실돼도 이미 구독된 종목을 같은 ID와 원래 부모 버전으로 다시 확인한다', async () => {
    const input = { assetId: 'asset-1', stockCode: '005930', stockName: '삼성전자', market: 'KRX' as const, quantity: 1 };
    const parent = asset({ type: 'stock', aggregateVersion: 3 });
    const parents = portfolioOptimisticProjection.subscribe(() => {}, 'house-1');
    const positions = stockHoldingOptimisticProjection.subscribe(() => {});
    parents.publish([parent], 'server');
    const attempt: PositionCreateAttempt = {};
    let received!: ReturnType<typeof portfolioReplies.addPosition>;
    mockedCommands.addPosition.mockImplementationOnce(async (...args) => {
      received = portfolioReplies.addPosition(...args);
      throw new Error('response lost');
    }).mockImplementationOnce(async () => received);

    await expect(addStockHolding(input, attempt)).rejects.toThrow('response lost');
    parents.publish([{ ...parent, aggregateVersion: 4 }], 'server');
    positions.publish([holding({ ...input, id: received.positionId, aggregateVersion: 1 })], 'server');
    await expect(addStockHolding(input, attempt)).resolves.toBe(received.positionId);
    const calls = mockedCommands.addPosition.mock.calls;
    expect(calls[0][4]).toBe(3);
    expect(calls[1]).toEqual(calls[0]);
  });

  test('코인 추가 실패는 즉시 표시한 항목을 되돌리고 같은 요청으로 재시도한다', async () => {
    const input = { assetId: 'asset-1', marketCode: 'KRW-BTC', coinName: '비트코인', quantity: 0.25 };
    portfolioOptimisticProjection.subscribe(() => {}, 'house-1').publish([asset({ type: 'crypto' })], 'server');
    cryptoHoldingOptimisticProjection.subscribe(() => {}).publish([], 'server');
    const attempt: PositionCreateAttempt = {};
    mockedCommands.addPosition.mockRejectedValueOnce(new Error('response lost'))
      .mockImplementationOnce(async (...args) => portfolioReplies.addPosition(...args));

    const pending = addCryptoHolding(input, attempt);
    const [first] = mockedCommands.addPosition.mock.calls;
    expect(first).toEqual(['house-1', 'crypto', input, expect.any(String), 3]);
    const id = `position-house-1-${first[3]}`;
    expect(cryptoHoldingOptimisticProjection.current(id)).toMatchObject(input);
    expect(cryptoHoldingOptimisticProjection.current(id)).not.toHaveProperty('holdingType');
    await expect(pending).rejects.toThrow('response lost');
    expect(cryptoHoldingOptimisticProjection.current(id)).toBeUndefined();
    await expect(addCryptoHolding(input, attempt)).resolves.toBe(id);
    expect(mockedCommands.addPosition.mock.calls[1]).toEqual(first);
    expect(cryptoHoldingOptimisticProjection.current(id)).toMatchObject(input);

    resetClientOptimisticProjections();
    await expect(addCryptoHolding(input, attempt)).rejects.toThrow('CLIENT_SESSION_RESET');
    expect(mockedCommands.addPosition).toHaveBeenCalledTimes(2);
  });

  test('사용자 변경이 없는 자산과 보유 항목은 저장 명령을 보내지 않는다', async () => {
    const parent = asset();
    portfolioOptimisticProjection.subscribe(() => {}, 'house-1').publish([parent], 'server');
    const position = holding();
    stockHoldingOptimisticProjection.subscribe(() => {}).publish([position], 'server');

    await updateAsset(parent.id, { ownerRef: { kind: 'household' } }, parent.aggregateVersion);
    await updateStockHolding(position.id, parent.id, { quantity: position.quantity }, position.aggregateVersion);
    expect(mockedCommands.updateAsset).not.toHaveBeenCalled();
    expect(mockedCommands.updatePosition).not.toHaveBeenCalled();
  });

  test('보유 항목 수정·삭제도 즉시 반영하고 실패 시 rollback한다', async () => {
    const rendered: StockHolding[][] = [];
    const subscription = stockHoldingOptimisticProjection.subscribe(
      (items) => rendered.push(items),
      (item) => item.assetId === 'asset-1'
    );
    subscription.publish([holding()], 'server');
    const updateCommand = deferred<void>();
    mockedCommands.updatePosition.mockImplementation((...args) => { const reply = portfolioReplies.updatePosition(...args); return updateCommand.promise.then(() => reply); });

    const updatePending = updateStockHolding('position-1', 'asset-1', { quantity: 20 }, 5);
    expect(rendered.at(-1)?.[0].quantity).toBe(20);
    expect(mockedCommands.updatePosition).toHaveBeenCalledWith(
      'house-1',
      'stock',
      'position-1',
      'asset-1',
      { quantity: 20 },
      5,
      3
    );
    updateCommand.reject(new Error('UPDATE_FAILED'));
    await expect(updatePending).rejects.toThrow('UPDATE_FAILED');
    expect(rendered.at(-1)?.[0].quantity).toBe(10);

    const deleteCommand = deferred<void>();
    mockedCommands.deletePosition.mockImplementation((...args) => { const reply = portfolioReplies.deletePosition(...args); return deleteCommand.promise.then(() => reply); });
    const deletePending = deleteStockHolding('position-1', 'asset-1', 5);
    expect(rendered.at(-1)).toEqual([]);
    deleteCommand.reject(new Error('DELETE_FAILED'));
    await expect(deletePending).rejects.toThrow('DELETE_FAILED');
    expect(rendered.at(-1)?.[0].id).toBe('position-1');
  });

  test.each([
    { sessionGeneration: 2 },
    { memberId: 'other', principalUid: 'other' },
    { accessMode: 'administrator-readonly' as const },
  ])('시세 갱신 실패가 같은 가구의 새 세션 %j에 영향을 주지 않는다', async next => {
    const old = deferred<number>();
    const current = deferred<number>();
    mockedCommands.refreshMarketValues.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
    const first = refreshAllMarketValues();
    setClientSessionScope({ householdId: 'house-1', memberId: 'member-1', sessionGeneration: 1, principalUid: 'uid', ...next });
    const second = refreshAllMarketValues();
    old.reject(new Error('이전 요청'));
    await expect(first).rejects.toThrow('이전 요청');
    expect(second).not.toBe(first);
    expect(refreshAllMarketValues()).toBe(second);
    expect(mockedCommands.refreshMarketValues).toHaveBeenCalledTimes(2);
    current.resolve(1);
    await second;
  });

  test('페이지 중복 mount가 겹쳐도 전체 시세 갱신 command는 한 번만 실행한다', async () => {
    const command = deferred<number>();
    mockedCommands.refreshMarketValues.mockReturnValue(command.promise);

    const first = refreshAllMarketValues();
    const second = refreshAllMarketValues();

    expect(second).toBe(first);
    expect(mockedCommands.refreshMarketValues).toHaveBeenCalledTimes(1);
    expect(mockedCommands.refreshMarketValues).toHaveBeenCalledWith('house-1', 'all');

    command.resolve(2);
    await first;
  });

  test('이전 session의 늦은 command 응답은 reset 뒤 새 session projection에 주입되지 않는다', async () => {
    const oldSubscription = portfolioOptimisticProjection.subscribe(
      () => undefined,
      'house-1'
    );
    oldSubscription.publish([asset()], 'server');
    const command = deferred<void>();
    mockedCommands.updateAsset.mockImplementation((...args) => { const reply = portfolioReplies.updateAsset(...args); return command.promise.then(() => reply); });
    const oldPending = updateAsset('asset-1', { memo: '이전 session 변경' }, 3);

    resetClientOptimisticProjections();
    const freshRendered: Asset[][] = [];
    const freshSubscription = portfolioOptimisticProjection.subscribe(
      (items) => freshRendered.push(items),
      'house-1'
    );
    freshSubscription.publish([
      asset({ aggregateVersion: 10, name: '새 session 값', memo: '새 session 메모' }),
    ], 'server');

    command.resolve();
    await oldPending;

    expect(freshRendered.at(-1)?.[0]).toMatchObject({
      aggregateVersion: 10,
      name: '새 session 값',
      memo: '새 session 메모',
    });
  });
});
