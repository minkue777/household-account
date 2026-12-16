import {
  asset, flushPromises, listenerArguments, mockedCommands,
  setupPortfolioAssetSync, snapshotAsset, stockHolding,
} from '../../../test-support/portfolioAssetSync';
import { portfolioReplies } from '../../../test-support/portfolioCommandReplies';
import {
  deleteAsset, subscribeToAssets, subscribeToHouseholdStockHoldings,
  updateAsset, updateStockHolding,
} from '@/lib/assetService';
import type { Asset } from '@/types/asset';

describe('자산 시작 snapshot과 수정 명령의 동기화 계약', () => {
  setupPortfolioAssetSync();

  test('사용자가 수정한 필드가 server에서 먼저 바뀌었으면 자동 rebase하지 않고 충돌시킨다', async () => {
    const rendered: Asset[][] = [];
    const unsubscribe = subscribeToAssets(
      (items) => rendered.push(items),
      [asset({ memo: '기존 메모' })]
    );
    const { next } = listenerArguments();

    const pending = updateAsset('asset-1', { memo: '내 메모' }, 3);
    expect(rendered.at(-1)?.[0].memo).toBe('내 메모');

    next({
      metadata: { fromCache: false },
      docs: [snapshotAsset(asset({
        aggregateVersion: 4,
        memo: '다른 기기의 메모',
      }))],
    });

    await expect(pending).rejects.toThrow('ASSET_VERSION_MISMATCH');
    expect(mockedCommands.updateAsset).not.toHaveBeenCalled();
    expect(rendered.at(-1)?.[0]).toMatchObject({
      aggregateVersion: 4,
      memo: '다른 기기의 메모',
    });
    unsubscribe();
  });

  test('캐시로 편집 폼을 연 뒤 서버 snapshot이 먼저 와도 실제 변경 필드만 최신 version에 반영한다', async () => {
    const cached = asset({ memo: '기존 메모' });
    const unsubscribe = subscribeToAssets(() => undefined, [cached]);
    const { next } = listenerArguments();
    next({
      metadata: { fromCache: false },
      docs: [snapshotAsset(asset({
        aggregateVersion: 4,
        name: '서버에서 바꾼 이름',
        memo: '기존 메모',
      }))],
    });

    await updateAsset(
      cached.id,
      {
        name: cached.name,
        currentBalance: cached.currentBalance,
        memo: '새 메모',
      },
      cached.aggregateVersion,
      cached
    );

    expect(mockedCommands.updateAsset).toHaveBeenCalledWith(
      'house-1',
      'asset-1',
      { memo: '새 메모' },
      4
    );
    unsubscribe();
  });

  test('캐시로 연 폼의 변경 필드를 서버가 먼저 바꿨으면 snapshot 도착 뒤에도 충돌로 보존한다', async () => {
    const cached = asset({ memo: '기존 메모' });
    const unsubscribe = subscribeToAssets(() => undefined, [cached]);
    const { next } = listenerArguments();
    next({
      metadata: { fromCache: false },
      docs: [snapshotAsset(asset({
        aggregateVersion: 4,
        memo: '다른 기기의 메모',
      }))],
    });

    await expect(updateAsset(
      cached.id,
      { memo: '내 새 메모' },
      cached.aggregateVersion,
      cached
    )).rejects.toThrow('ASSET_VERSION_MISMATCH');
    expect(mockedCommands.updateAsset).not.toHaveBeenCalled();
    unsubscribe();
  });

  test('캐시 자산 삭제는 첫 권위 snapshot까지 기다리고 내용이 같을 때 최신 version을 사용한다', async () => {
    const cached = asset();
    const unsubscribe = subscribeToAssets(() => undefined, [cached]);
    const { next } = listenerArguments();
    const pending = deleteAsset(
      cached.id,
      cached.aggregateVersion,
      cached
    );
    expect(mockedCommands.deleteAsset).not.toHaveBeenCalled();

    next({
      metadata: { fromCache: false },
      docs: [snapshotAsset(asset({ aggregateVersion: 4 }))],
    });
    await pending;
    expect(mockedCommands.deleteAsset).toHaveBeenCalledWith(
      'house-1',
      'asset-1',
      4
    );
    unsubscribe();
  });

  test.each([false, true])('캐시 자산 삭제에서 표시 이름을 제외하고 ownerRef 변경 여부(%s)로 충돌을 판단한다', async changedOwner => {
    const cached = asset({ ownerRef: { kind: 'profile', profileId: 'child' }, owner: '아이' });
    const unsubscribe = subscribeToAssets(() => undefined, [cached]);
    const { next } = listenerArguments();
    const pending = deleteAsset(cached.id, cached.aggregateVersion, cached);
    const result = changedOwner
      ? expect(pending).rejects.toThrow('ASSET_VERSION_MISMATCH')
      : expect(pending).resolves.toBeUndefined();
    next({ metadata: { fromCache: false }, docs: [snapshotAsset(asset({
      aggregateVersion: 4,
      ownerRef: { kind: 'profile', profileId: changedOwner ? 'another' : 'child' },
    }))] });
    await result;
    if (changedOwner) expect(mockedCommands.deleteAsset).not.toHaveBeenCalled();
    else expect(mockedCommands.deleteAsset).toHaveBeenCalledWith('house-1', 'asset-1', 4);
    unsubscribe();
  });

  test('version mismatch 뒤 floor보다 최신 server snapshot으로 한 번만 안전 재시도한다', async () => {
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

    await updateAsset('asset-1', { memo: '선행 저장' }, 3, asset());
    const afterFirst = rendered.at(-1)![0];
    const mismatch = Object.assign(
      new Error('asset conflict'),
      { code: 'ASSET_VERSION_MISMATCH' }
    );
    mockedCommands.updateAsset
      .mockRejectedValueOnce(mismatch)
      .mockImplementationOnce(async (...args) => portfolioReplies.updateAsset(...args));

    const pending = updateAsset(
      'asset-1',
      { currentBalance: 20_000_001 },
      afterFirst.aggregateVersion,
      afterFirst
    );
    await flushPromises();
    expect(mockedCommands.updateAsset).toHaveBeenLastCalledWith(
      'house-1',
      'asset-1',
      { currentBalance: 20_000_001 },
      4
    );

    next({
      metadata: { fromCache: false },
      docs: [snapshotAsset(asset({
        aggregateVersion: 5,
        memo: '선행 저장',
        name: '외부에서 바꾼 이름',
      }))],
    });
    await pending;
    expect(mockedCommands.updateAsset).toHaveBeenLastCalledWith(
      'house-1',
      'asset-1',
      { currentBalance: 20_000_001 },
      5
    );
    expect(mockedCommands.updateAsset).toHaveBeenCalledTimes(3);
    unsubscribe();
  });

  test('version mismatch 뒤 사용자가 바꾼 같은 필드가 서버에서 달라졌으면 재시도하지 않는다', async () => {
    const cached = asset({ memo: '기존 메모' });
    const unsubscribe = subscribeToAssets(() => undefined, [cached]);
    const { next } = listenerArguments();
    next({
      metadata: { fromCache: false },
      docs: [snapshotAsset(cached)],
    });
    const mismatch = Object.assign(
      new Error('asset conflict'),
      { code: 'ASSET_VERSION_MISMATCH' }
    );
    mockedCommands.updateAsset.mockRejectedValueOnce(mismatch);

    const pending = updateAsset(
      cached.id,
      { memo: '내 메모' },
      cached.aggregateVersion,
      cached
    );
    await flushPromises();
    next({
      metadata: { fromCache: false },
      docs: [snapshotAsset(asset({
        aggregateVersion: 4,
        memo: '다른 기기의 메모',
      }))],
    });

    await expect(pending).rejects.toThrow('ASSET_VERSION_MISMATCH');
    expect(mockedCommands.updateAsset).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  test('position quote-only 갱신은 quantity 변경과 충돌하지 않고 최신 version으로 이어 붙인다', async () => {
    const unsubscribe = subscribeToHouseholdStockHoldings(() => undefined);
    const { next } = listenerArguments();
    next({
      metadata: { fromCache: false },
      docs: [snapshotAsset(stockHolding())],
    });
    const mismatch = Object.assign(
      new Error('position conflict'),
      { code: 'POSITION_VERSION_MISMATCH' }
    );
    mockedCommands.updatePosition
      .mockRejectedValueOnce(mismatch)
      .mockImplementationOnce(async (...args) => portfolioReplies.updatePosition(...args));

    const base = stockHolding();
    const pending = updateStockHolding(
      base.id,
      base.assetId,
      { quantity: 11 },
      base.aggregateVersion,
      base
    );
    await flushPromises();
    next({
      metadata: { fromCache: false },
      docs: [snapshotAsset(stockHolding({
        aggregateVersion: 4,
        currentPrice: 81_000,
      }))],
    });
    await pending;

    expect(mockedCommands.updatePosition).toHaveBeenLastCalledWith(
      'house-1',
      'stock',
      'stock-1',
      'asset-1',
      { quantity: 11 },
      4,
      3
    );
    expect(mockedCommands.updatePosition).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  test('오래 열린 폼의 시스템 자동화 필드는 보내지 않고 실제 메모 변경만 최신 자산에 rebase한다', async () => {
    const editBase = asset({
      memo: '기존 메모',
      lastAutoContributionMonth: '',
    });
    const latest = asset({
      aggregateVersion: 4,
      memo: '기존 메모',
      currentBalance: 20_100_000,
      lastAutoContributionMonth: '2026-07',
    });
    const unsubscribe = subscribeToAssets(() => undefined, [editBase]);
    const { next } = listenerArguments();
    next({
      metadata: { fromCache: false },
      docs: [snapshotAsset(latest)],
    });

    await updateAsset(
      editBase.id,
      {
        memo: '사용자 메모',
        currentBalance: editBase.currentBalance,
        lastAutoContributionMonth: latest.lastAutoContributionMonth,
      },
      editBase.aggregateVersion,
      editBase
    );

    expect(mockedCommands.updateAsset).toHaveBeenCalledWith(
      'house-1',
      editBase.id,
      { memo: '사용자 메모' },
      4
    );
    unsubscribe();
  });

  test.each([1, 3])('실물 금 충돌 뒤 최신 수량 %i돈이 편집 기준과 같을 때만 새 시세로 재평가한다', async quantity => {
    const editBase = asset({ type: 'gold', subType: '실물', quantity: 1, currentBalance: 500_000 });
    const unsubscribe = subscribeToAssets(() => undefined, [editBase]);
    const { next } = listenerArguments();
    next({ metadata: { fromCache: false }, docs: [snapshotAsset(editBase)] });
    mockedCommands.updateAsset.mockRejectedValueOnce(
      Object.assign(new Error('충돌'), { code: 'ASSET_VERSION_MISMATCH' })
    );
    const pending = updateAsset(editBase.id, { quantity: 2, currentBalance: 1_000_000 }, editBase.aggregateVersion, editBase);
    await flushPromises();
    next({ metadata: { fromCache: false }, docs: [
      snapshotAsset({ ...editBase, quantity, currentBalance: 510_000 * quantity, aggregateVersion: 4 }),
    ] });
    if (quantity === 1) {
      await pending;
      expect(mockedCommands.updateAsset).toHaveBeenLastCalledWith(
        'house-1', editBase.id, { quantity: 2, currentBalance: 1_020_000 }, 4
      );
    } else {
      await expect(pending).rejects.toThrow('ASSET_VERSION_MISMATCH');
      expect(mockedCommands.updateAsset).toHaveBeenCalledTimes(1);
    }
    unsubscribe();
  });

  test('실물 금 시세가 갱신된 뒤 수량 저장은 파생 잔액을 포함해 최신 version에 rebase한다', async () => {
    const editBase = asset({
      type: 'gold',
      subType: '실물',
      quantity: 1,
      currentBalance: 500_000,
    });
    const latest = asset({
      type: 'gold',
      subType: '실물',
      aggregateVersion: 4,
      quantity: 1,
      currentBalance: 510_000,
    });
    const unsubscribe = subscribeToAssets(() => undefined, [editBase]);
    const { next } = listenerArguments();
    next({
      metadata: { fromCache: false },
      docs: [snapshotAsset(latest)],
    });

    await updateAsset(
      editBase.id,
      {
        quantity: 2,
        currentBalance: 1_020_000,
      },
      editBase.aggregateVersion,
      editBase
    );

    expect(mockedCommands.updateAsset).toHaveBeenCalledWith(
      'house-1',
      editBase.id,
      {
        quantity: 2,
        currentBalance: 1_020_000,
      },
      4
    );
    unsubscribe();
  });
});
