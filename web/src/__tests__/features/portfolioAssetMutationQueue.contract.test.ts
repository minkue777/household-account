import {
  asset, deferred, flushPromises, listenerArguments,
  mockedCommands, setupPortfolioAssetSync, snapshotAsset, stockHolding,
} from '../../../test-support/portfolioAssetSync';
import { portfolioReplies } from '../../../test-support/portfolioCommandReplies';
import {
  deleteAsset, deleteStockHolding, subscribeToAssets, subscribeToHouseholdStockHoldings,
  updateAsset, updateAssetOrders, updateStockHolding,
} from '@/lib/assetService';
import type { Asset, StockHolding } from '@/types/asset';

describe('자산 시작 snapshot과 수정 명령의 동기화 계약', () => {
  setupPortfolioAssetSync();

  test('전체 재정렬 명령은 자리가 그대로인 다른 명의 계좌도 최신 버전으로 검증한다', async () => {
    const items = [
      asset({ id: 'a', order: 0, aggregateVersion: 3 }),
      asset({ id: 'other', order: 1, aggregateVersion: 7 }),
      asset({ id: 'b', order: 2, aggregateVersion: 5 }),
    ];
    const unsubscribe = subscribeToAssets(() => undefined, items);
    listenerArguments().next({ metadata: { fromCache: false }, docs: items.map(item => snapshotAsset(item)) });
    const order = [{ id: 'b', order: 0 }, { id: 'other', order: 1 }, { id: 'a', order: 2 }];
    await updateAssetOrders(order);
    expect(mockedCommands.reorderAssets).toHaveBeenCalledWith('house-1', order, { a: 3, other: 7, b: 5 });
    unsubscribe();
  });

  test('첫 server snapshot을 기다리는 연속 수정은 fresh version부터 FIFO로 이어진다', async () => {
    const rendered: Asset[][] = [];
    const unsubscribe = subscribeToAssets(
      (items) => rendered.push(items),
      [asset()]
    );
    const { next } = listenerArguments();
    const firstCommand = deferred<void>();
    const secondCommand = deferred<void>();
    mockedCommands.updateAsset
      .mockImplementationOnce((...args) => { const reply = portfolioReplies.updateAsset(...args); return firstCommand.promise.then(() => reply); })
      .mockImplementationOnce((...args) => { const reply = portfolioReplies.updateAsset(...args); return secondCommand.promise.then(() => reply); });

    const firstPending = updateAsset('asset-1', { memo: '첫 수정' }, 3);
    const firstProjected = rendered.at(-1)![0];
    const secondPending = updateAsset(
      'asset-1',
      {
        memo: '첫 수정',
        currentBalance: 20_000_001,
      },
      firstProjected.aggregateVersion
    );

    next({
      metadata: { fromCache: false },
      docs: [snapshotAsset(asset({
        aggregateVersion: 5,
        name: '서버 최신 이름',
      }))],
    });
    await flushPromises();
    expect(mockedCommands.updateAsset).toHaveBeenNthCalledWith(
      1,
      'house-1',
      'asset-1',
      { memo: '첫 수정' },
      5
    );

    firstCommand.resolve();
    await firstPending;
    await flushPromises();
    expect(mockedCommands.updateAsset).toHaveBeenNthCalledWith(
      2,
      'house-1',
      'asset-1',
      { currentBalance: 20_000_001 },
      6
    );

    secondCommand.resolve();
    await secondPending;
    expect(rendered.at(-1)?.[0]).toMatchObject({
      aggregateVersion: 7,
      name: '서버 최신 이름',
      memo: '첫 수정',
      currentBalance: 20_000_001,
    });
    unsubscribe();
  });

  test('첫 startup command 전송 뒤 추가 저장도 command floor에서 FIFO로 이어진다', async () => {
    const rendered: Asset[][] = [];
    const unsubscribe = subscribeToAssets(
      (items) => rendered.push(items),
      [asset()]
    );
    const { next } = listenerArguments();
    const firstCommand = deferred<void>();
    const secondCommand = deferred<void>();
    mockedCommands.updateAsset
      .mockImplementationOnce((...args) => { const reply = portfolioReplies.updateAsset(...args); return firstCommand.promise.then(() => reply); })
      .mockImplementationOnce((...args) => { const reply = portfolioReplies.updateAsset(...args); return secondCommand.promise.then(() => reply); });

    const firstPending = updateAsset('asset-1', { memo: '첫 수정' }, 3);
    next({
      metadata: { fromCache: false },
      docs: [snapshotAsset(asset({ aggregateVersion: 5 }))],
    });
    await flushPromises();
    expect(rendered.at(-1)?.[0].aggregateVersion).toBeGreaterThanOrEqual(5);

    const afterServerSnapshot = rendered.at(-1)![0];
    const secondPending = updateAsset(
      'asset-1',
      { currentBalance: 20_000_001 },
      afterServerSnapshot.aggregateVersion
    );
    firstCommand.resolve();
    await firstPending;
    await flushPromises();

    expect(mockedCommands.updateAsset).toHaveBeenNthCalledWith(
      2,
      'house-1',
      'asset-1',
      { currentBalance: 20_000_001 },
      6
    );
    secondCommand.resolve();
    await secondPending;
    unsubscribe();
  });

  test('자산 update 직후 delete는 같은 entity FIFO에서 선행 성공 version을 사용한다', async () => {
    const rendered: Asset[][] = [];
    const unsubscribe = subscribeToAssets(
      (items) => rendered.push(items),
      [asset()]
    );
    const { next } = listenerArguments();
    next({
      metadata: { fromCache: false },
      docs: [snapshotAsset(asset())],
    });
    const updateCommand = deferred<void>();
    mockedCommands.updateAsset.mockImplementation((...args) => { const reply = portfolioReplies.updateAsset(...args); return updateCommand.promise.then(() => reply); });

    const updatePending = updateAsset('asset-1', { memo: '삭제 전 수정' }, 3);
    const projected = rendered.at(-1)![0];
    const deletePending = deleteAsset(
      projected.id,
      projected.aggregateVersion,
      projected
    );
    expect(mockedCommands.deleteAsset).not.toHaveBeenCalled();

    updateCommand.resolve();
    await updatePending;
    await flushPromises();
    expect(mockedCommands.deleteAsset).toHaveBeenCalledWith(
      'house-1',
      'asset-1',
      4
    );
    await deletePending;
    unsubscribe();
  });

  test('position update 직후 delete도 같은 entity FIFO로 직렬화한다', async () => {
    const rendered: StockHolding[][] = [];
    const unsubscribe = subscribeToHouseholdStockHoldings(
      (items) => rendered.push(items)
    );
    const { next } = listenerArguments();
    next({
      metadata: { fromCache: false },
      docs: [snapshotAsset(stockHolding())],
    });
    const updateCommand = deferred<void>();
    mockedCommands.updatePosition.mockImplementation((...args) => { const reply = portfolioReplies.updatePosition(...args); return updateCommand.promise.then(() => reply); });

    const updatePending = updateStockHolding(
      'stock-1',
      'asset-1',
      { quantity: 11 },
      3
    );
    const projected = rendered.at(-1)![0];
    const deletePending = deleteStockHolding(
      projected.id,
      projected.assetId,
      projected.aggregateVersion,
      projected
    );
    expect(mockedCommands.deletePosition).not.toHaveBeenCalled();

    updateCommand.resolve();
    await updatePending;
    await flushPromises();
    expect(mockedCommands.deletePosition).toHaveBeenCalledWith(
      'house-1',
      'stock',
      'stock-1',
      'asset-1',
      4,
      3
    );
    await deletePending;
    unsubscribe();
  });

  test('메모 입력 뒤 즉시 삭제해도 같은 자산 FIFO에서 저장 성공 version으로 삭제한다', async () => {
    const rendered: Asset[][] = [];
    const unsubscribe = subscribeToAssets(
      (items) => rendered.push(items),
      [asset()]
    );
    const { next } = listenerArguments();
    next({
      metadata: { fromCache: false },
      docs: [snapshotAsset(asset())],
    });
    const updateCommand = deferred<void>();
    mockedCommands.updateAsset.mockImplementation((...args) => { const reply = portfolioReplies.updateAsset(...args); return updateCommand.promise.then(() => reply); });

    const updatePending = updateAsset(
      'asset-1',
      { memo: '출자금 메모' },
      3,
      asset()
    );
    const projected = rendered.at(-1)![0];
    const deletePending = deleteAsset(
      projected.id,
      projected.aggregateVersion,
      projected
    );

    expect(mockedCommands.deleteAsset).not.toHaveBeenCalled();
    updateCommand.resolve();
    await updatePending;
    await flushPromises();
    expect(mockedCommands.deleteAsset).toHaveBeenCalledWith(
      'house-1',
      'asset-1',
      4
    );
    await deletePending;
    unsubscribe();
  });

  test('메모 지움과 잔액 수정을 연속 저장한 뒤 삭제해도 모든 command를 FIFO로 보낸다', async () => {
    const initial = asset({ memo: '지울 메모' });
    const rendered: Asset[][] = [];
    const unsubscribe = subscribeToAssets(
      (items) => rendered.push(items),
      [initial]
    );
    const { next } = listenerArguments();
    next({
      metadata: { fromCache: false },
      docs: [snapshotAsset(initial)],
    });
    const clearMemoCommand = deferred<void>();
    const balanceCommand = deferred<void>();
    mockedCommands.updateAsset
      .mockImplementationOnce((...args) => { const reply = portfolioReplies.updateAsset(...args); return clearMemoCommand.promise.then(() => reply); })
      .mockImplementationOnce((...args) => { const reply = portfolioReplies.updateAsset(...args); return balanceCommand.promise.then(() => reply); });

    const clearMemoPending = updateAsset(
      'asset-1',
      { memo: '' },
      3,
      initial
    );
    const afterMemoClear = rendered.at(-1)![0];
    const balancePending = updateAsset(
      'asset-1',
      { currentBalance: 20_500_000 },
      afterMemoClear.aggregateVersion,
      afterMemoClear
    );
    const afterBalance = rendered.at(-1)![0];
    const deletePending = deleteAsset(
      'asset-1',
      afterBalance.aggregateVersion,
      afterBalance
    );

    await flushPromises();
    expect(mockedCommands.updateAsset).toHaveBeenCalledTimes(1);
    expect(mockedCommands.deleteAsset).not.toHaveBeenCalled();
    clearMemoCommand.resolve();
    await clearMemoPending;
    await flushPromises();
    expect(mockedCommands.updateAsset).toHaveBeenLastCalledWith(
      'house-1',
      'asset-1',
      { currentBalance: 20_500_000 },
      4
    );
    balanceCommand.resolve();
    await balancePending;
    await flushPromises();
    expect(mockedCommands.deleteAsset).toHaveBeenCalledWith(
      'house-1',
      'asset-1',
      5
    );
    await deletePending;
    unsubscribe();
  });

  test('자산 update 뒤 reorder는 선행 command를 기다리고 최신 version floor를 보존한다', async () => {
    const first = asset();
    const second = asset({
      id: 'asset-2',
      name: '두 번째 자산',
      order: 1,
    });
    const rendered: Asset[][] = [];
    const unsubscribe = subscribeToAssets(
      (items) => rendered.push(items),
      [first, second]
    );
    const { next } = listenerArguments();
    next({
      metadata: { fromCache: false },
      docs: [snapshotAsset(first), snapshotAsset(second)],
    });
    const updateCommand = deferred<void>();
    mockedCommands.updateAsset.mockImplementation((...args) => { const reply = portfolioReplies.updateAsset(...args); return updateCommand.promise.then(() => reply); });

    const updatePending = updateAsset(first.id, { memo: '먼저 저장' }, 3, first);
    const reorderPending = updateAssetOrders([
      { id: second.id, order: 0 },
      { id: first.id, order: 1 },
    ]);
    expect(mockedCommands.reorderAssets).not.toHaveBeenCalled();

    updateCommand.resolve();
    await updatePending;
    await flushPromises();
    expect(mockedCommands.reorderAssets).toHaveBeenCalledWith(
      'house-1',
      [
        { id: second.id, order: 0 },
        { id: first.id, order: 1 },
      ],
      { [first.id]: 4, [second.id]: 3 }
    );
    await reorderPending;
    expect(rendered.at(-1)?.find(({ id }) => id === first.id)).toMatchObject({
      aggregateVersion: 5,
      memo: '먼저 저장',
      order: 1,
    });
    unsubscribe();
  });

  test('reorder 응답 전에 더 최신 snapshot이 와도 존재하지 않는 version floor를 만들지 않는다', async () => {
    const first = asset();
    const second = asset({
      id: 'asset-2',
      name: '두 번째 자산',
      order: 1,
    });
    const rendered: Asset[][] = [];
    const unsubscribe = subscribeToAssets(
      (items) => rendered.push(items),
      [first, second]
    );
    const { next } = listenerArguments();
    next({
      metadata: { fromCache: false },
      docs: [snapshotAsset(first), snapshotAsset(second)],
    });
    const reorderCommand = deferred<void>();
    mockedCommands.reorderAssets.mockImplementation((...args) => { const reply = portfolioReplies.reorderAssets(...args); return reorderCommand.promise.then(() => reply); });

    const reorderPending = updateAssetOrders([
      { id: second.id, order: 0 },
      { id: first.id, order: 1 },
    ]);
    await flushPromises();

    // The reorder has already committed at version 4, and a separate update
    // advances the server to version 5 before the callable response arrives.
    next({
      metadata: { fromCache: false },
      docs: [
        snapshotAsset(first),
        snapshotAsset(second),
      ].map((_, index) => (
        index === 0
          ? snapshotAsset(asset({
              aggregateVersion: 5,
              order: 1,
              memo: '외부 갱신',
            }))
          : snapshotAsset(asset({
              id: second.id,
              name: second.name,
              aggregateVersion: 5,
              order: 0,
            }))
      )),
    });
    reorderCommand.resolve();
    await reorderPending;

    const latest = rendered.at(-1)!.find(({ id }) => id === first.id)!;
    expect(latest).toMatchObject({
      aggregateVersion: 5,
      order: 1,
      memo: '외부 갱신',
    });

    await updateAsset(
      first.id,
      { currentBalance: 21_000_000 },
      latest.aggregateVersion,
      latest
    );
    expect(mockedCommands.updateAsset).toHaveBeenLastCalledWith(
      'house-1',
      first.id,
      { currentBalance: 21_000_000 },
      5
    );
    unsubscribe();
  });

  test('reorder 직후 update와 delete도 reorder 성공 뒤 순서대로 실행한다', async () => {
    const first = asset();
    const second = asset({
      id: 'asset-2',
      name: '두 번째 자산',
      order: 1,
    });
    const rendered: Asset[][] = [];
    const unsubscribe = subscribeToAssets(
      (items) => rendered.push(items),
      [first, second]
    );
    const { next } = listenerArguments();
    next({
      metadata: { fromCache: false },
      docs: [snapshotAsset(first), snapshotAsset(second)],
    });
    const reorderCommand = deferred<void>();
    const updateCommand = deferred<void>();
    mockedCommands.reorderAssets.mockImplementation((...args) => { const reply = portfolioReplies.reorderAssets(...args); return reorderCommand.promise.then(() => reply); });
    mockedCommands.updateAsset.mockImplementation((...args) => { const reply = portfolioReplies.updateAsset(...args); return updateCommand.promise.then(() => reply); });

    const reorderPending = updateAssetOrders([
      { id: second.id, order: 0 },
      { id: first.id, order: 1 },
    ]);
    const afterReorder = rendered.at(-1)!.find(({ id }) => id === first.id)!;
    const updatePending = updateAsset(
      first.id,
      { memo: '재정렬 뒤 메모' },
      afterReorder.aggregateVersion,
      afterReorder
    );
    const afterUpdate = rendered.at(-1)!.find(({ id }) => id === first.id)!;
    const deletePending = deleteAsset(
      first.id,
      afterUpdate.aggregateVersion,
      afterUpdate
    );
    expect(mockedCommands.updateAsset).not.toHaveBeenCalled();
    expect(mockedCommands.deleteAsset).not.toHaveBeenCalled();

    reorderCommand.resolve();
    await reorderPending;
    await flushPromises();
    expect(mockedCommands.updateAsset).toHaveBeenCalledWith(
      'house-1',
      first.id,
      { memo: '재정렬 뒤 메모' },
      4
    );
    updateCommand.resolve();
    await updatePending;
    await flushPromises();
    expect(mockedCommands.deleteAsset).toHaveBeenCalledWith(
      'house-1',
      first.id,
      5
    );
    await deletePending;
    unsubscribe();
  });
});
