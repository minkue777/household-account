import {
  asset, deferred, flushPromises, listenerArguments,
  mockedCommands, setupPortfolioAssetSync, snapshotAsset, stockHolding,
} from '../../../test-support/portfolioAssetSync';
import { assetView, confirmedReply, positionView } from '../../../test-support/portfolioCommandReplies';
import {
  subscribeToAssets, subscribeToHouseholdStockHoldings,
  updateAsset, updateStockHolding,
} from '@/lib/assetService';
import type { Asset } from '@/types/asset';

describe('자산 시작 snapshot과 수정 명령의 동기화 계약', () => {
  setupPortfolioAssetSync();

  test('확정 업무 필드·버전을 그대로 쓰고 commit 시각을 합성하지 않으며 늦은 캐시를 덮는다', async () => {
    const rendered: Asset[][] = [];
    const original = asset();
    const stop = subscribeToAssets(items => rendered.push(items));
    const listener = listenerArguments();
    listener.next({ metadata: { fromCache: false }, docs: [snapshotAsset(original)] });
    mockedCommands.updateAsset.mockResolvedValue(confirmedReply([
      assetView({ ...original, name: '서버 정규화', memo: '서버 확정', aggregateVersion: 9 }),
    ]));
    await updateAsset(original.id, { name: '  입력 이름  ' }, 3);
    expect(rendered.at(-1)?.[0]).toMatchObject({
      name: '서버 정규화', memo: '서버 확정', aggregateVersion: 9,
      createdAt: original.createdAt, updatedAt: original.updatedAt,
    });
    listener.next({ metadata: { fromCache: true }, docs: [snapshotAsset(original)] });
    expect(rendered.at(-1)?.[0].aggregateVersion).toBe(9);
    stop();
  });

  test('확정 응답보다 최신 snapshot을 이미 받았다면 이전 결과로 되돌리지 않는다', async () => {
    const rendered: Asset[][] = [];
    const original = asset();
    const stop = subscribeToAssets(items => rendered.push(items));
    const listener = listenerArguments();
    listener.next({ metadata: { fromCache: false }, docs: [snapshotAsset(original)] });
    const response = deferred<ReturnType<typeof confirmedReply>>();
    mockedCommands.updateAsset.mockReturnValue(response.promise);
    const pending = updateAsset(original.id, { memo: '내 수정' }, 3);
    listener.next({ metadata: { fromCache: false }, docs: [snapshotAsset(asset({ memo: '더 최신 수정', aggregateVersion: 8 }))] });
    response.resolve(confirmedReply([assetView({ ...original, memo: '내 수정', aggregateVersion: 4 })]));
    await pending;
    expect(rendered.at(-1)?.[0]).toMatchObject({ memo: '더 최신 수정', aggregateVersion: 8 });
    stop();
  });

  test('과거 receipt의 빈 응답은 버전을 추정하지 않고 실제 서버 조회를 기다린다', async () => {
    const original = asset();
    const stop = subscribeToAssets(() => {});
    const listener = listenerArguments();
    listener.next({ metadata: { fromCache: false }, docs: [snapshotAsset(original)] });
    mockedCommands.updateAsset.mockResolvedValue({});
    const finished = jest.fn();
    const pending = updateAsset(original.id, { memo: '과거 명령' }, 3).then(finished);
    await flushPromises();
    expect(finished).not.toHaveBeenCalled();
    listener.next({ metadata: { fromCache: true }, docs: [snapshotAsset(asset({ memo: '과거 명령', aggregateVersion: 4 }))] });
    await flushPromises();
    expect(finished).not.toHaveBeenCalled();
    listener.next({ metadata: { fromCache: false }, docs: [snapshotAsset(asset({ memo: '과거 명령', aggregateVersion: 4 }))] });
    await pending;
    expect(finished).toHaveBeenCalledTimes(1);
    stop();
  });

  test('종목 응답의 부모 자산 버전으로 다음 명령을 보내고 다른 계좌의 결과는 거절한다', async () => {
    const parent = asset({ type: 'stock' });
    const position = stockHolding();
    const stopAsset = subscribeToAssets(() => {});
    listenerArguments().next({ metadata: { fromCache: false }, docs: [snapshotAsset(parent)] });
    const stopStock = subscribeToHouseholdStockHoldings(() => {});
    listenerArguments().next({ metadata: { fromCache: false }, docs: [snapshotAsset(position)] });
    const saved = { ...position, quantity: 11, aggregateVersion: 4 };
    mockedCommands.updatePosition.mockResolvedValue(confirmedReply(
      [assetView({ ...parent, aggregateVersion: 7, currentBalance: 880_000 })],
      [positionView(saved, 'stock')],
    ));
    await updateStockHolding(position.id, parent.id, { quantity: 11 }, 3);
    mockedCommands.updatePosition.mockResolvedValue(confirmedReply([], [positionView({ ...saved, assetId: 'other-account', aggregateVersion: 5 }, 'stock')]));
    await expect(updateStockHolding(position.id, parent.id, { quantity: 12 }, 4)).rejects.toThrow('PORTFOLIO_CONFIRMATION_INVALID');
    expect(mockedCommands.updatePosition).toHaveBeenLastCalledWith('house-1', 'stock', position.id, parent.id, { quantity: 12 }, 4, 7);
    stopStock();
    stopAsset();
  });
});
