import { getClientSessionScope, requireClientSessionScope, type ClientSessionScope } from '@/composition/clientSessionScope';
import { portfolioCommands } from '@/features/portfolio/application/portfolioCommands';
import { portfolioOptimisticProjection } from '@/features/portfolio/application/portfolioOptimisticProjection';
import { createHouseholdCommandId } from '@/platform/functions-api/householdCommandClient';
import type { PortfolioMutationResult } from '@/platform/functions-api/portfolioCommandResult';
import type { Asset, AssetInput } from '@/types/asset';
import {
  assetAuthoritativeStates, assetUpdateQueueGeneration, assetUpdateTails, authoritativeEntity,
  capturedStartupEntity, needsAuthoritativeBase, recordCommandFloor, waitForAuthoritativeEntity,
} from './assets/portfolioAuthority';
import { confirmedAsset, recordConfirmationAssets } from './assets/portfolioConfirmation';
import {
  assetConflictPatch, assetPatchForVersion, changedFieldsStillMatch, intendedAssetPatch, isAssetVersionMismatch, sameAssetContent,
} from './assets/portfolioEdit';

export {
  addCryptoHolding, addStockHolding, deleteCryptoHolding, deleteStockHolding,
  updateCryptoHolding, updateStockHolding, type PositionCreateAttempt,
} from './assets/holdingMutations';
export {
  getAllStockHoldings, subscribeToAssets, subscribeToHouseholdCryptoHoldings, subscribeToHouseholdStockHoldings,
} from './assets/portfolioSubscriptions';

/**
 * 자산 추가
 */
export async function addAsset(
  input: AssetInput,
  commandId = createHouseholdCommandId('portfolio-create'),
  draftSession?: ClientSessionScope,
): Promise<string> {
  if (draftSession && draftSession !== getClientSessionScope()) throw new Error('CLIENT_SESSION_RESET');
  const householdId = requireClientSessionScope().householdId;
  const generation = assetUpdateQueueGeneration;
  const assetId = `asset-${householdId}-${commandId}`;
  const now = new Date();
  const optimisticAsset: Asset = {
    ...input,
    id: assetId,
    aggregateVersion: 1,
    householdId,
    createdAt: now,
    updatedAt: now,
  };
  const mutationId = portfolioOptimisticProjection.current(assetId) ? undefined : portfolioOptimisticProjection.beginCreate(optimisticAsset);
  try {
    const result = await portfolioCommands.createAsset(
      householdId,
      input,
      commandId
    );
    if (result.assetId !== assetId) throw new Error('ASSET_ID_CONTRACT_MISMATCH');
    if (generation !== assetUpdateQueueGeneration) throw new Error('CLIENT_SESSION_RESET');
    const canonical = await confirmedAsset(result, optimisticAsset, 0, generation);
    if (generation !== assetUpdateQueueGeneration) throw new Error('CLIENT_SESSION_RESET');
    recordConfirmationAssets(result.confirmation, householdId);
    if (mutationId) portfolioOptimisticProjection.commitCreate(mutationId, canonical);
    return result.assetId;
  } catch (error) {
    if (mutationId) portfolioOptimisticProjection.rollback(mutationId);
    throw error;
  }
}

function trackAssetMutation(assets: readonly { id: string }[], pending: Promise<void>) {
  assets.forEach(({ id }) => assetUpdateTails.set(id, pending));
  const clear = () => {
    assets.forEach(({ id }) => {
      // 앞선 요청이 끝나도 뒤에 이어진 저장이나 새 세션의 대기열은 유지합니다.
      if (assetUpdateTails.get(id) === pending) assetUpdateTails.delete(id);
    });
  };
  void pending.then(clear, clear);
}

/**
 * 자산 수정
 */
export async function updateAsset(
  id: string,
  data: Partial<Asset>,
  expectedVersion: number,
  editBase?: Asset
): Promise<void> {
  const current = portfolioOptimisticProjection.current(id);
  if (!current) throw new Error('ASSET_READ_MODEL_REQUIRED');
  const householdId = requireClientSessionScope().householdId;
  const authoritativeState = assetAuthoritativeStates.get(householdId);
  const capturedStartupBase = capturedStartupEntity(
    authoritativeState,
    id,
    expectedVersion
  );
  const suppliedEditBase =
    editBase?.id === id
    && editBase.aggregateVersion === expectedVersion
      ? editBase
      : undefined;
  const mutationBase = suppliedEditBase ?? capturedStartupBase ?? current;
  const effectivePatch = intendedAssetPatch(mutationBase, current, data);
  const conflictPatch = assetConflictPatch(mutationBase, effectivePatch);
  if (Object.keys(effectivePatch).length === 0) return;
  const previousUpdate = assetUpdateTails.get(id);
  const queueGeneration = assetUpdateQueueGeneration;
  const mutationId = previousUpdate === undefined
    ? portfolioOptimisticProjection.beginUpdate(id, effectivePatch)
    : portfolioOptimisticProjection.beginQueuedUpdate(id, effectivePatch);
  const pendingUpdate = (async () => {
    try {
      if (previousUpdate !== undefined) {
        await previousUpdate;
      }
      if (queueGeneration !== assetUpdateQueueGeneration) {
        throw new Error('CLIENT_SESSION_RESET');
      }

      let commandBase = current;
      let result: PortfolioMutationResult;
      let commandExpectedVersion =
        previousUpdate === undefined
          ? expectedVersion
          : current.aggregateVersion;
      if (authoritativeState && needsAuthoritativeBase(
        authoritativeState, id, expectedVersion, previousUpdate, capturedStartupBase
      )) {
        const fresh = await waitForAuthoritativeEntity(
          authoritativeState,
          id,
          queueGeneration
        );
        if (queueGeneration !== assetUpdateQueueGeneration) {
          throw new Error('CLIENT_SESSION_RESET');
        }

        if (!changedFieldsStillMatch(mutationBase, fresh, conflictPatch)) {
          throw new Error('ASSET_VERSION_MISMATCH');
        }
        commandBase = fresh;
        commandExpectedVersion = fresh.aggregateVersion;
      }

      try {
        result = await portfolioCommands.updateAsset(
          householdId,
          id,
          assetPatchForVersion(commandBase, effectivePatch),
          commandExpectedVersion
        );
      } catch (error) {
        if (
          !isAssetVersionMismatch(error)
          || authoritativeState === undefined
        ) {
          throw error;
        }
        const fresh = await waitForAuthoritativeEntity(
          authoritativeState,
          id,
          queueGeneration,
          commandExpectedVersion
        );
        if (!changedFieldsStillMatch(mutationBase, fresh, conflictPatch)) {
          throw new Error('ASSET_VERSION_MISMATCH');
        }
        commandBase = fresh;
        commandExpectedVersion = fresh.aggregateVersion;
        result = await portfolioCommands.updateAsset(
          householdId,
          id,
          assetPatchForVersion(commandBase, effectivePatch),
          commandExpectedVersion
        );
      }
      if (queueGeneration !== assetUpdateQueueGeneration) return;
      const canonical = await confirmedAsset(result, commandBase, commandExpectedVersion, queueGeneration);
      if (queueGeneration === assetUpdateQueueGeneration) {
        recordConfirmationAssets(result.confirmation, householdId);
        recordCommandFloor(assetAuthoritativeStates, householdId, canonical);
        portfolioOptimisticProjection.commitUpdate(mutationId, canonical);
      }
    } catch (error) {
      portfolioOptimisticProjection.rollback(mutationId);
      throw error;
    }
  })();

  trackAssetMutation([{ id }], pendingUpdate);
  await pendingUpdate;
}

/**
 * 자산 순서 일괄 업데이트
 */
export async function updateAssetOrders(assetOrders: { id: string; order: number }[]): Promise<void> {
  const normalized = assetOrders.map(({ id }, order) => ({ id, order }));
  const householdId = requireClientSessionScope().householdId;
  const queueGeneration = assetUpdateQueueGeneration;
  const previousById = new Map(
    normalized.map(({ id }) => [id, assetUpdateTails.get(id)])
  );
  const planned = normalized.map((update) => {
    const current = portfolioOptimisticProjection.current(update.id);
    if (!current) throw new Error('ASSET_READ_MODEL_REQUIRED');
    return { current, update };
  });
  const changed = planned.filter(({ current, update }) => current.order !== update.order);
  if (changed.length === 0) return;
  const mutations: Array<{
    current: Asset;
    update: { id: string; order: number };
    mutationId: string;
  }> = [];
  try {
    changed.forEach(({ current, update }) => {
      mutations.push({
        current,
        update,
        mutationId: previousById.get(update.id) === undefined
          ? portfolioOptimisticProjection.beginUpdate(
              update.id,
              { order: update.order }
            )
          : portfolioOptimisticProjection.beginQueuedUpdate(
              update.id,
              { order: update.order }
            ),
      });
    });
  } catch (error) {
    mutations.forEach(({ mutationId }) =>
      portfolioOptimisticProjection.rollback(mutationId)
    );
    throw error;
  }

  const priorMutations = Array.from(
    new Set(
      Array.from(previousById.values()).filter(
        (pending): pending is Promise<void> => pending !== undefined
      )
    )
  );
  const pendingReorder = (async () => {
    try {
      await Promise.all(priorMutations);
      if (queueGeneration !== assetUpdateQueueGeneration) {
        throw new Error('CLIENT_SESSION_RESET');
      }
      // Freeze the command base before sending. A listener may observe a
      // separate, newer write while this command is in flight; deriving the
      // reorder version from that response-time snapshot would invent a
      // version that this command never created.
      const commandBases = new Map(
        planned.map(({ current, update }) => {
          const authoritative = assetAuthoritativeStates.get(householdId);
          return [
            update.id,
            authoritative === undefined
              ? current
              : authoritativeEntity(authoritative, update.id) ?? current,
          ] as const;
        })
      );
      const result = await portfolioCommands.reorderAssets(householdId, normalized, Object.fromEntries(Array.from(commandBases, ([id, base]) => [id, base.aggregateVersion])));
      if (queueGeneration !== assetUpdateQueueGeneration) return;
      for (const { current, update, mutationId } of mutations) {
        const commandBase = commandBases.get(update.id) ?? current;
        if (queueGeneration !== assetUpdateQueueGeneration) return;
        const canonical = await confirmedAsset(result, commandBase, commandBase.aggregateVersion, queueGeneration);
        if (queueGeneration !== assetUpdateQueueGeneration) throw new Error('CLIENT_SESSION_RESET');
        recordCommandFloor(assetAuthoritativeStates, householdId, canonical);
        portfolioOptimisticProjection.commitUpdate(mutationId, canonical);
      }
    } catch (error) {
      mutations.forEach(({ mutationId }) =>
        portfolioOptimisticProjection.rollback(mutationId)
      );
      throw error;
    }
  })();

  trackAssetMutation(normalized, pendingReorder);
  await pendingReorder;
}

/**
 * 자산 논리 삭제 (이력과 보유 내역은 운영 복구를 위해 보존)
 */
export async function deleteAsset(
  id: string,
  expectedVersion: number,
  editBase?: Asset
): Promise<void> {
  const current = portfolioOptimisticProjection.current(id);
  if (!current) throw new Error('ASSET_READ_MODEL_REQUIRED');
  const householdId = requireClientSessionScope().householdId;
  const queueGeneration = assetUpdateQueueGeneration;
  const previousMutation = assetUpdateTails.get(id);
  const authoritativeState = assetAuthoritativeStates.get(householdId);
  const capturedStartupBase = capturedStartupEntity(
    authoritativeState,
    id,
    expectedVersion
  );
  const mutationBase =
    editBase?.id === id
    && editBase.aggregateVersion === expectedVersion
      ? editBase
      : capturedStartupBase ?? current;
  const mutationId = previousMutation === undefined
    ? portfolioOptimisticProjection.beginDelete(id)
    : portfolioOptimisticProjection.beginQueuedDelete(id);
  const pendingDelete = (async () => {
    try {
      if (previousMutation !== undefined) {
        await previousMutation;
      }
      if (queueGeneration !== assetUpdateQueueGeneration) {
        throw new Error('CLIENT_SESSION_RESET');
      }

      let commandExpectedVersion =
        previousMutation === undefined
          ? expectedVersion
          : current.aggregateVersion;
      if (authoritativeState && needsAuthoritativeBase(
        authoritativeState, id, expectedVersion, previousMutation, capturedStartupBase
      )) {
        const fresh = await waitForAuthoritativeEntity(
          authoritativeState,
          id,
          queueGeneration
        );
        if (!sameAssetContent(mutationBase, fresh)) {
          throw new Error('ASSET_VERSION_MISMATCH');
        }
        commandExpectedVersion = fresh.aggregateVersion;
      }
      try {
        await portfolioCommands.deleteAsset(
          householdId,
          id,
          commandExpectedVersion
        );
      } catch (error) {
        if (
          !isAssetVersionMismatch(error)
          || authoritativeState === undefined
        ) {
          throw error;
        }
        const fresh = await waitForAuthoritativeEntity(
          authoritativeState,
          id,
          queueGeneration,
          commandExpectedVersion
        );
        if (!sameAssetContent(mutationBase, fresh)) {
          throw new Error('ASSET_VERSION_MISMATCH');
        }
        commandExpectedVersion = fresh.aggregateVersion;
        await portfolioCommands.deleteAsset(
          householdId,
          id,
          commandExpectedVersion
        );
      }
      if (queueGeneration === assetUpdateQueueGeneration) {
        portfolioOptimisticProjection.commitDelete(mutationId);
      }
    } catch (error) {
      portfolioOptimisticProjection.rollback(mutationId);
      throw error;
    }
  })();

  trackAssetMutation([{ id }], pendingDelete);
  await pendingDelete;
}

export async function refreshAssetMarketValues(
  assetId: string,
  assetClass: 'stock' | 'crypto' | 'physical-gold'
): Promise<void> {
  await portfolioCommands.refreshMarketValues(requireClientSessionScope().householdId, assetClass, assetId);
}
