import {
  asset, cryptoHolding, deferred, flushPromises, listenerArguments,
  mockedCommands, mockOnSnapshot, setupPortfolioAssetSync, snapshotAsset, stockHolding,
} from '../../../test-support/portfolioAssetSync';
import { portfolioReplies } from '../../../test-support/portfolioCommandReplies';
import { resetClientOptimisticProjections } from '@/composition/resetClientOptimisticProjections';
import {
  deleteCryptoHolding, subscribeToAssets, subscribeToHouseholdCryptoHoldings,
  subscribeToHouseholdStockHoldings, updateAsset, updateStockHolding,
} from '@/lib/assetService';
import { collection, collectionGroup, db } from '@/platform/read-model/firestoreReadModel';
import type { Asset, StockHolding } from '@/types/asset';

describe('자산 시작 snapshot과 수정 명령의 동기화 계약', () => {
  setupPortfolioAssetSync();

  test('문서가 그대로인 서버 확인은 자산을 다시 변환하지 않고 대기 중인 수정을 시작한다', async () => {
    const source = jest.fn();
    const stop = subscribeToAssets(jest.fn(), undefined, source);
    const { next } = listenerArguments();
    const doc = snapshotAsset(asset());
    const data = jest.fn(doc.data);
    const unchanged = { docs: [{ id: doc.id, data }], size: 1, docChanges: () => [] };
    next({ ...unchanged, metadata: { fromCache: true } });
    const pending = updateAsset(doc.id, { memo: '확인 후 수정' }, 3);
    await flushPromises();
    expect(mockedCommands.updateAsset).not.toHaveBeenCalled();
    next({ ...unchanged, metadata: { fromCache: false } });
    await pending;
    expect(mockedCommands.updateAsset).toHaveBeenCalledTimes(1);
    expect(data).toHaveBeenCalledTimes(1);
    expect(source.mock.calls[1][0]).toBe(source.mock.calls[0][0]);
    const changed = snapshotAsset(asset({ currentBalance: 99, aggregateVersion: 5 }));
    const updated = { docs: [changed], size: 1, docChanges: () => [{ type: 'modified', doc: changed }] };
    next({ ...updated, metadata: { fromCache: false } });
    expect(source.mock.calls.at(-1)[0][0].currentBalance).toBe(99);
    stop();
  });

  test('자산 변환에 실패하면 다음 서버 확인은 이전 원본을 재사용하지 않는다', () => {
    const source = jest.fn();
    const stop = subscribeToAssets(jest.fn(), undefined, source);
    const { next } = listenerArguments();
    const original = snapshotAsset(asset());
    next({ docs: [original], metadata: { fromCache: true } });
    const broken = { ...original, data: () => { throw new Error('invalid document'); } };
    const failed = { docs: [broken], size: 1, docChanges: () => [{ type: 'modified', doc: broken }] };
    expect(() => next({ ...failed, metadata: { fromCache: true } })).toThrow('invalid document');
    expect(source).toHaveBeenCalledTimes(1);
    const latest = snapshotAsset(asset({ currentBalance: 77, aggregateVersion: 4 }));
    const recovered = { docs: [latest], size: 1, docChanges: () => [] };
    next({ ...recovered, metadata: { fromCache: false } });
    expect(source.mock.calls.at(-1)[0][0].currentBalance).toBe(77);
    stop();
  });

  test.each(['주식', '코인'])('%s 메타데이터만 바뀌어도 구독 신호를 유지하고 재진입 시 첫 문서를 다시 읽는다', kind => {
    const publish = jest.fn();
    const start = () => kind === '주식' ? subscribeToHouseholdStockHoldings(publish) : subscribeToHouseholdCryptoHoldings(publish);
    const stop = start();
    const { next } = listenerArguments();
    const doc = snapshotAsset(kind === '주식' ? stockHolding() : cryptoHolding());
    const data = jest.fn(doc.data);
    const unchanged = { docs: [{ id: doc.id, data }], size: 1, docChanges: () => [] };
    next({ ...unchanged, metadata: { fromCache: true } });
    publish.mockClear();
    next({ ...unchanged, metadata: { fromCache: false } });
    expect(publish).toHaveBeenCalledWith([expect.objectContaining({ id: doc.id })]);
    expect(data).toHaveBeenCalledTimes(1);
    const removed = { docs: [], size: 0, docChanges: () => [{ type: 'removed', doc }] };
    next({ ...removed, metadata: { fromCache: false } });
    expect(publish).toHaveBeenLastCalledWith([]);
    stop();
    const stopAgain = start();
    listenerArguments().next({ ...unchanged, metadata: { fromCache: false } });
    expect(data).toHaveBeenCalledTimes(2);
    stopAgain();
  });

  test('정본만 저장된 자산과 Position의 자동화·한글 분류·0원 시세를 표시하며 가구 및 종류로 조회한다', () => {
    const assetRows: Asset[][] = [];
    const unsubscribeAsset = subscribeToAssets(items => assetRows.push(items));
    expect(collection).toHaveBeenLastCalledWith(db, 'households', 'house-1', 'assets');
    const assetNext = listenerArguments().next;
    assetNext({ metadata: { fromCache: false }, docs: [{ id: 'asset-1', data: () => ({
      householdId: 'house-1', assetId: 'asset-1', name: '정본 적금', type: 'savings', subType: 'installment',
      ownerRef: { kind: 'household' }, lifecycleState: 'active', currentBalance: 100_000, aggregateVersion: 4,
      createdAt: '2026-07-01T00:00:00.000Z', updatedAt: '2026-09-18T00:00:00.000Z',
      automation: { recurringContributionAmount: 20_000, recurringContributionDay: 25, lastAutoContributionMonth: '2026-09' },
    }) }] });
    expect(assetRows.at(-1)).toEqual([expect.objectContaining({
      name: '정본 적금', subType: '적금', owner: '가구', isActive: true, currentBalance: 100_000,
      recurringContributionAmount: 20_000, recurringContributionDay: 25, lastAutoContributionMonth: '2026-09',
      createdAt: new Date('2026-07-01T00:00:00.000Z'), updatedAt: new Date('2026-09-18T00:00:00.000Z'),
    })]);
    const holdings: StockHolding[][] = [];
    const unsubscribeStock = subscribeToHouseholdStockHoldings(items => holdings.push(items));
    expect(collectionGroup).toHaveBeenLastCalledWith(db, 'positions');
    expect(mockOnSnapshot.mock.calls.at(-1)?.[0]).toEqual({ kind: 'query', constraints: [
      { kind: 'collectionGroup', segments: [db, 'positions'] },
      { kind: 'where', args: ['householdId', '==', 'house-1'] },
      { kind: 'where', args: ['positionKind', '==', 'stock'] },
      { kind: 'where', args: ['lifecycleState', '==', 'active'] },
    ] });
    listenerArguments().next({ metadata: { fromCache: false }, docs: [{ id: 'position-1', data: () => ({
      householdId: 'house-1', assetId: 'asset-1', positionKind: 'stock', instrumentCode: 'EW001',
      instrumentName: '국민성장펀드', instrumentType: 'fund', market: 'KOFIA_FUND', lifecycleState: 'active',
      quantity: 0, averagePriceInWon: 1_000, priceScale: 1_000, lastQuote: { priceInWon: 0 }, aggregateVersion: 2,
    }) }] });
    expect(holdings.at(-1)).toEqual([expect.objectContaining({
      stockCode: 'EW001', stockName: '국민성장펀드', instrumentType: 'fund', market: 'KOFIA_FUND',
      quantity: 0, avgPrice: 1_000, currentPrice: 0, priceScale: 1_000,
    })]);
    unsubscribeStock();
    unsubscribeAsset();
  });

  test('자산 구독은 캐시와 서버 snapshot을 구분해 후속 시세 갱신 시점을 결정하게 한다', () => {
    const sources: boolean[] = [];
    const unsubscribe = subscribeToAssets(
      () => undefined,
      [asset()],
      (_assets, metadata) => sources.push(metadata.fromCache)
    );
    const { next } = listenerArguments();

    next({
      metadata: { fromCache: true },
      docs: [snapshotAsset(asset())],
    });
    next({
      metadata: { fromCache: false },
      docs: [snapshotAsset(asset())],
    });

    expect(sources).toEqual([true, false]);
    unsubscribe();
  });

  test('cached 자산은 즉시 보여주되 첫 server snapshot 전 수정 명령은 보내지 않고 안전하게 rebase한다', async () => {
    const rendered: Asset[][] = [];
    const unsubscribe = subscribeToAssets(
      (items) => rendered.push(items),
      [asset()]
    );
    const { options, next } = listenerArguments();
    const command = deferred<void>();
    mockedCommands.updateAsset.mockImplementation((...args) => { const reply = portfolioReplies.updateAsset(...args); return command.promise.then(() => reply); });

    const pending = updateAsset(
      'asset-1',
      {
        name: '새마을금고 출자금',
        currentBalance: 20_000_000,
        memo: '사용자가 입력한 메모',
      },
      3
    );

    expect(options).toEqual({ includeMetadataChanges: true });
    expect(rendered.at(-1)?.[0].memo).toBe('사용자가 입력한 메모');
    expect(mockedCommands.updateAsset).not.toHaveBeenCalled();

    next({
      metadata: { fromCache: true },
      docs: [snapshotAsset(asset())],
    });
    await flushPromises();
    expect(mockedCommands.updateAsset).not.toHaveBeenCalled();

    next({
      metadata: { fromCache: false },
      docs: [snapshotAsset(asset({
        aggregateVersion: 4,
        name: '외부에서 바꾼 이름',
      }))],
    });
    await flushPromises();

    expect(mockedCommands.updateAsset).toHaveBeenCalledWith(
      'house-1',
      'asset-1',
      { memo: '사용자가 입력한 메모' },
      4
    );
    command.resolve();
    await pending;
    expect(rendered.at(-1)?.[0]).toMatchObject({
      aggregateVersion: 5,
      name: '외부에서 바꾼 이름',
      memo: '사용자가 입력한 메모',
    });
    unsubscribe();
  });

  test('unmount 뒤 다시 cached subscribe하면 새 server snapshot 전 수정은 다시 대기한다', async () => {
    const firstUnsubscribe = subscribeToAssets(() => undefined, [asset()]);
    const firstListener = listenerArguments();
    firstListener.next({
      metadata: { fromCache: false },
      docs: [snapshotAsset(asset())],
    });
    firstUnsubscribe();

    const rendered: Asset[][] = [];
    const secondUnsubscribe = subscribeToAssets(
      (items) => rendered.push(items),
      [asset()]
    );
    const secondListener = listenerArguments();
    const command = deferred<void>();
    mockedCommands.updateAsset.mockImplementation((...args) => { const reply = portfolioReplies.updateAsset(...args); return command.promise.then(() => reply); });

    const pending = updateAsset('asset-1', { currentBalance: 20_000_001 }, 3);
    expect(rendered.at(-1)?.[0].currentBalance).toBe(20_000_001);
    expect(mockedCommands.updateAsset).not.toHaveBeenCalled();

    secondListener.next({
      metadata: { fromCache: true },
      docs: [snapshotAsset(asset())],
    });
    await flushPromises();
    expect(mockedCommands.updateAsset).not.toHaveBeenCalled();

    secondListener.next({
      metadata: { fromCache: false },
      docs: [snapshotAsset(asset({ aggregateVersion: 4 }))],
    });
    await flushPromises();
    expect(mockedCommands.updateAsset).toHaveBeenCalledWith(
      'house-1',
      'asset-1',
      { currentBalance: 20_000_001 },
      4
    );

    command.resolve();
    await pending;
    secondUnsubscribe();
  });

  test('첫 snapshot 대기 중 session reset이면 명령을 보내지 않고 즉시 취소한다', async () => {
    const rendered: Asset[][] = [];
    subscribeToAssets((items) => rendered.push(items), [asset()]);

    const pending = updateAsset('asset-1', { memo: '취소할 수정' }, 3);
    expect(rendered.at(-1)?.[0].memo).toBe('취소할 수정');

    resetClientOptimisticProjections();

    await expect(pending).rejects.toThrow('CLIENT_SESSION_RESET');
    expect(mockedCommands.updateAsset).not.toHaveBeenCalled();
  });

  test('첫 snapshot listener가 실패하면 대기하던 수정도 즉시 실패하고 rollback한다', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const rendered: Asset[][] = [];
    const unsubscribe = subscribeToAssets(
      (items) => rendered.push(items),
      [asset()]
    );
    const { error } = listenerArguments();

    const pending = updateAsset('asset-1', { memo: '실패할 수정' }, 3);
    error(new Error('listener failed'));

    await expect(pending).rejects.toThrow('ASSET_AUTHORITATIVE_READ_FAILED');
    expect(mockedCommands.updateAsset).not.toHaveBeenCalled();
    expect(rendered.at(-1)?.[0].memo).toBe('');
    unsubscribe();
    consoleError.mockRestore();
  });

  test('첫 snapshot이 영원히 오지 않아도 수정 promise를 무기한 남기지 않는다', async () => {
    jest.useFakeTimers();
    const unsubscribe = subscribeToAssets(() => undefined, [asset()]);

    const pending = updateAsset('asset-1', { memo: '시간 초과 수정' }, 3);
    jest.advanceTimersByTime(20_000);

    await expect(pending).rejects.toThrow('ASSET_AUTHORITATIVE_READ_TIMEOUT');
    expect(mockedCommands.updateAsset).not.toHaveBeenCalled();
    unsubscribe();
  });

  test('listener 재구독 사이의 cleanup은 권위 snapshot 대기 중인 저장을 취소하지 않는다', async () => {
    const firstUnsubscribe = subscribeToAssets(() => undefined, [asset()]);
    const pending = updateAsset('asset-1', { memo: '재구독 저장' }, 3);
    firstUnsubscribe();
    await flushPromises();
    expect(mockedCommands.updateAsset).not.toHaveBeenCalled();

    const secondUnsubscribe = subscribeToAssets(() => undefined, [asset()]);
    const { next } = listenerArguments();
    next({
      metadata: { fromCache: false },
      docs: [snapshotAsset(asset({ aggregateVersion: 4 }))],
    });
    await pending;
    expect(mockedCommands.updateAsset).toHaveBeenCalledWith(
      'house-1',
      'asset-1',
      { memo: '재구독 저장' },
      4
    );
    secondUnsubscribe();
  });

  test('terminal listener 오류 뒤 새 저장은 20초 timeout 대신 즉시 같은 오류로 실패한다', async () => {
    const unsubscribe = subscribeToAssets(() => undefined, [asset()]);
    const { error } = listenerArguments();
    const firstPending = updateAsset('asset-1', { memo: '첫 저장' }, 3);
    error(new Error('listener failed'));
    await expect(firstPending).rejects.toThrow('ASSET_AUTHORITATIVE_READ_FAILED');

    const secondPending = updateAsset('asset-1', { memo: '두 번째 저장' }, 3);
    await expect(secondPending).rejects.toThrow('ASSET_AUTHORITATIVE_READ_FAILED');
    expect(mockedCommands.updateAsset).not.toHaveBeenCalled();
    unsubscribe();
  });

  test('복수 listener 중 하나의 오류는 다른 listener의 권위 snapshot 대기를 깨지 않는다', async () => {
    const firstUnsubscribe = subscribeToAssets(() => undefined, [asset()]);
    const firstListener = listenerArguments();
    const secondUnsubscribe = subscribeToAssets(() => undefined, [asset()]);
    const secondListener = listenerArguments();
    const pending = updateAsset('asset-1', { memo: '복수 구독 저장' }, 3);

    firstListener.error(new Error('one listener failed'));
    await flushPromises();
    expect(mockedCommands.updateAsset).not.toHaveBeenCalled();

    secondListener.next({
      metadata: { fromCache: false },
      docs: [snapshotAsset(asset({ aggregateVersion: 4 }))],
    });
    await pending;
    expect(mockedCommands.updateAsset).toHaveBeenCalledWith(
      'house-1',
      'asset-1',
      { memo: '복수 구독 저장' },
      4
    );
    firstUnsubscribe();
    secondUnsubscribe();
  });

  test('보유 종목 수정과 삭제도 첫 권위 snapshot 전에는 command를 보내지 않는다', async () => {
    const unsubscribeStock = subscribeToHouseholdStockHoldings(
      () => undefined
    );
    const stockListener = listenerArguments();
    stockListener.next({
      metadata: { fromCache: true },
      docs: [snapshotAsset(stockHolding())],
    });
    const stockPending = updateStockHolding(
      'stock-1',
      'asset-1',
      { quantity: 11 },
      3,
      stockHolding()
    );
    expect(mockedCommands.updatePosition).not.toHaveBeenCalled();
    stockListener.next({
      metadata: { fromCache: false },
      docs: [snapshotAsset(stockHolding({
        aggregateVersion: 4,
        currentPrice: 81_000,
      }))],
    });
    await stockPending;
    expect(mockedCommands.updatePosition).toHaveBeenCalledWith(
      'house-1',
      'stock',
      'stock-1',
      'asset-1',
      { quantity: 11 },
      4,
      3
    );
    unsubscribeStock();

    const unsubscribeCrypto = subscribeToHouseholdCryptoHoldings(
      () => undefined
    );
    const cryptoListener = listenerArguments();
    cryptoListener.next({
      metadata: { fromCache: true },
      docs: [snapshotAsset(cryptoHolding())],
    });
    const cryptoPending = deleteCryptoHolding(
      'crypto-1',
      'asset-2',
      3,
      cryptoHolding()
    );
    expect(mockedCommands.deletePosition).not.toHaveBeenCalled();
    cryptoListener.next({
      metadata: { fromCache: false },
      docs: [snapshotAsset(cryptoHolding({ aggregateVersion: 4 }))],
    });
    await cryptoPending;
    expect(mockedCommands.deletePosition).toHaveBeenCalledWith(
      'house-1',
      'crypto',
      'crypto-1',
      'asset-2',
      4,
      3
    );
    unsubscribeCrypto();
  });

  test('주식 읽기가 실패해도 코인 구독은 계속 수신하며 각 구독을 한 번만 정리한다', () => {
    const stopStock = jest.fn();
    const stopCrypto = jest.fn();
    mockOnSnapshot.mockReturnValueOnce(stopStock).mockReturnValueOnce(stopCrypto);
    const stockError = jest.fn();
    const cryptoError = jest.fn();
    const coins = jest.fn();
    const closeStocks = subscribeToHouseholdStockHoldings(jest.fn(), stockError);
    const stock = listenerArguments();
    const closeCoins = subscribeToHouseholdCryptoHoldings(coins, cryptoError);
    const crypto = listenerArguments();
    const failure = new Error('offline');
    stock.error(failure);
    closeStocks();
    closeStocks();
    expect(stockError).toHaveBeenCalledWith(failure);
    expect(stopStock).toHaveBeenCalledTimes(1);
    expect(stopCrypto).not.toHaveBeenCalled();
    crypto.next({ metadata: { fromCache: false }, docs: [snapshotAsset(cryptoHolding())] });
    expect(coins).toHaveBeenLastCalledWith([expect.objectContaining({ id: 'crypto-1' })]);
    expect(cryptoError).not.toHaveBeenCalled();
    closeCoins();
    closeCoins();
    expect(stopCrypto).toHaveBeenCalledTimes(1);
  });

  test.each(['asset', 'stock', 'crypto'])('읽기 오류와 늦은 응답이 %s 목록을 비우지 않는다', kind => {
    const publish = jest.fn();
    const fail = jest.fn();
    const stop = kind === 'asset' ? subscribeToAssets(publish, undefined, undefined, fail)
      : kind === 'stock' ? subscribeToHouseholdStockHoldings(publish, fail)
      : subscribeToHouseholdCryptoHoldings(publish, fail);
    const listener = listenerArguments();
    const value = kind === 'asset' ? asset() : kind === 'stock' ? stockHolding() : cryptoHolding();
    listener.next({ metadata: { fromCache: false }, docs: [snapshotAsset(value)] });
    const previous = publish.mock.calls.at(-1)?.[0];
    const failure = new Error('unavailable');
    listener.error(failure);
    expect(fail).toHaveBeenCalledWith(failure);
    expect(publish).toHaveBeenLastCalledWith(previous);
    expect(previous).toHaveLength(1);
    const count = publish.mock.calls.length;
    stop();
    listener.next({ metadata: { fromCache: false }, docs: [] });
    listener.error(new Error('late'));
    expect(publish).toHaveBeenCalledTimes(count);
    expect(fail).toHaveBeenCalledTimes(1);
  });
});
