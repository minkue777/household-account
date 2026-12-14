import { requireClientSessionScope } from '@/composition/clientSessionScope';
import { portfolioCommands } from '@/features/portfolio/application/portfolioCommands';
import {
  cryptoHoldingOptimisticProjection,
  portfolioOptimisticProjection,
  stockHoldingOptimisticProjection,
} from '@/features/portfolio/application/portfolioOptimisticProjection';
import { createHouseholdCommandId } from '@/platform/functions-api/householdCommandClient';
import type { PortfolioMutationResult } from '@/platform/functions-api/portfolioCommandResult';
import type { OptimisticEntityProjection } from '@/platform/read-model/optimisticEntityProjection';
import type { CryptoHolding, CryptoHoldingInput, StockHolding, StockHoldingInput } from '@/types/asset';
import {
  assetAuthoritativeStates, assetUpdateQueueGeneration, authoritativeEntity, capturedStartupEntity,
  cryptoAuthoritativeStates, cryptoMutationTails, needsAuthoritativeBase, recordCommandFloor,
  stockAuthoritativeStates, stockMutationTails, waitForAuthoritativeEntity, type AuthoritativeState,
} from './portfolioAuthority';
import { confirmedCrypto, confirmedStock, recordConfirmationAssets } from './portfolioConfirmation';
import {
  changedFieldsStillMatch, intendedPatch, isAssetVersionMismatch, isPositionVersionMismatch, sameEntityContent,
} from './portfolioEdit';

function assetVersionForPositionCommand(assetId: string): number {
  const state = assetAuthoritativeStates.get(requireClientSessionScope().householdId);
  const asset = (state && authoritativeEntity(state, assetId)) ?? portfolioOptimisticProjection.current(assetId);
  if (!asset) throw new Error('ASSET_READ_MODEL_REQUIRED');
  return asset.aggregateVersion;
}

/** Keep the exact request for a create whose response may have been lost. */
export interface PositionCreateAttempt {
  request?: { commandId: string; assetVersion: number; householdId: string; generation: number };
}

function positionCreateRequest(attempt: PositionCreateAttempt, assetId: string, householdId: string) {
  const generation = assetUpdateQueueGeneration;
  if (attempt.request && (attempt.request.householdId !== householdId || attempt.request.generation !== generation)) {
    throw new Error('CLIENT_SESSION_RESET');
  }
  return attempt.request ??= {
    commandId: createHouseholdCommandId('portfolio-position-create'),
    assetVersion: assetVersionForPositionCommand(assetId),
    generation,
    householdId,
  };
}

type HoldingMetadata = Pick<StockHolding, 'id' | 'aggregateVersion' | 'householdId' | 'createdAt' | 'updatedAt'>;

function positionMutations<T extends StockHolding | CryptoHolding, Input extends StockHoldingInput | CryptoHoldingInput>(
  kind: 'stock' | 'crypto',
  projection: OptimisticEntityProjection<T>,
  states: Map<string, AuthoritativeState<T>>,
  tails: Map<string, Promise<void>>,
  readConfirmedHolding: (result: PortfolioMutationResult, base: T, version: number, generation: number) => Promise<T>,
  newHolding: (input: Input, metadata: HoldingMetadata) => T,
) {
  async function add(input: Input, attempt: PositionCreateAttempt = {}): Promise<string> {
    const householdId = requireClientSessionScope().householdId;
    const generation = assetUpdateQueueGeneration;
    const { commandId, assetVersion } = positionCreateRequest(attempt, input.assetId, householdId);
    const positionId = `position-${householdId}-${commandId}`;
    const now = new Date();
    const optimisticHolding = newHolding(input, {
      id: positionId,
      aggregateVersion: 1,
      householdId,
      createdAt: now,
      updatedAt: now,
    });
    const mutationId = projection.current(positionId) ? undefined : projection.beginCreate(optimisticHolding);
    try {
      const result = await portfolioCommands.addPosition(householdId, kind, input, commandId, assetVersion);
      if (result.positionId !== positionId) throw new Error('POSITION_ID_CONTRACT_MISMATCH');
      if (generation !== assetUpdateQueueGeneration) throw new Error('CLIENT_SESSION_RESET');
      const canonical = await readConfirmedHolding(result, optimisticHolding, 0, generation);
      if (generation !== assetUpdateQueueGeneration) throw new Error('CLIENT_SESSION_RESET');
      recordConfirmationAssets(result.confirmation, householdId);
      if (mutationId) projection.commitCreate(mutationId, canonical);
      return result.positionId;
    } catch (error) {
      if (isAssetVersionMismatch(error)) delete attempt.request;
      if (mutationId) projection.rollback(mutationId);
      throw error;
    }
  }

  async function save(id: string, assetId: string, expectedVersion: number, editBase?: T, changes?: Partial<T>) {
    const current = projection.current(id);
    if (!current) throw new Error(kind === 'stock' ? 'STOCK_POSITION_READ_MODEL_REQUIRED' : 'CRYPTO_POSITION_READ_MODEL_REQUIRED');
    if (current.assetId !== assetId) throw new Error('ASSET_SCOPE_MISMATCH');
    const householdId = requireClientSessionScope().householdId;
    const generation = assetUpdateQueueGeneration;
    const previous = tails.get(id);
    const state = states.get(householdId);
    const startupBase = capturedStartupEntity(state, id, expectedVersion);
    const base = editBase?.id === id && editBase.aggregateVersion === expectedVersion
      ? editBase : startupBase ?? current;
    const patch = changes === undefined ? undefined : intendedPatch(base, current, changes);
    if (patch && Object.keys(patch).length === 0) return;

    let mutationId: string;
    if (patch) {
      mutationId = previous ? projection.beginQueuedUpdate(id, patch) : projection.beginUpdate(id, patch);
    } else {
      mutationId = previous ? projection.beginQueuedDelete(id) : projection.beginDelete(id);
    }

    const send = (version: number) => {
      const assetVersion = assetVersionForPositionCommand(assetId);
      return patch
        ? portfolioCommands.updatePosition(householdId, kind, id, assetId, patch, version, assetVersion)
        : portfolioCommands.deletePosition(householdId, kind, id, assetId, version, assetVersion);
    };
    const latestBase = async (confirmedState: AuthoritativeState<T>, afterVersion?: number) => {
      const fresh = await waitForAuthoritativeEntity(confirmedState, id, generation, afterVersion);
      if (!(patch ? changedFieldsStillMatch(base, fresh, patch) : sameEntityContent(base, fresh))) {
        throw new Error('ASSET_VERSION_MISMATCH');
      }
      return fresh;
    };
    const run = async () => {
      if (previous) await previous;
      if (generation !== assetUpdateQueueGeneration) throw new Error('CLIENT_SESSION_RESET');
      let commandBase = current;
      let version = previous ? current.aggregateVersion : expectedVersion;
      if (state && needsAuthoritativeBase(state, id, expectedVersion, previous, startupBase)) {
        commandBase = await latestBase(state);
        version = commandBase.aggregateVersion;
      }
      let result: PortfolioMutationResult;
      try {
        result = await send(version);
      } catch (error) {
        if (!isPositionVersionMismatch(error) || !state) throw error;
        commandBase = await latestBase(state, version);
        version = commandBase.aggregateVersion;
        result = await send(version);
      }
      if (generation !== assetUpdateQueueGeneration) return;
      if (patch) {
        const canonical = await readConfirmedHolding(result, commandBase, version, generation);
        if (generation !== assetUpdateQueueGeneration) return;
        recordConfirmationAssets(result.confirmation, householdId);
        recordCommandFloor(states, householdId, canonical);
        projection.commitUpdate(mutationId, canonical);
      } else {
        recordConfirmationAssets(result.confirmation, householdId);
        projection.commitDelete(mutationId);
      }
    };
    const pending = run().catch(error => {
      projection.rollback(mutationId);
      throw error;
    });
    tails.set(id, pending);
    try {
      await pending;
    } finally {
      if (tails.get(id) === pending) tails.delete(id);
    }
  }

  return {
    add,
    update: (id: string, assetId: string, changes: Partial<T>, expectedVersion: number, editBase?: T) =>
      save(id, assetId, expectedVersion, editBase, changes),
    remove: (id: string, assetId: string, expectedVersion: number, editBase?: T) =>
      save(id, assetId, expectedVersion, editBase),
  };
}

export const { add: addStockHolding, update: updateStockHolding, remove: deleteStockHolding } = positionMutations(
  'stock', stockHoldingOptimisticProjection, stockAuthoritativeStates, stockMutationTails, confirmedStock,
  (input: StockHoldingInput, metadata): StockHolding => ({ ...input, ...metadata, holdingType: input.holdingType ?? 'stock' })
);

export const { add: addCryptoHolding, update: updateCryptoHolding, remove: deleteCryptoHolding } = positionMutations(
  'crypto', cryptoHoldingOptimisticProjection, cryptoAuthoritativeStates, cryptoMutationTails, confirmedCrypto,
  (input: CryptoHoldingInput, metadata): CryptoHolding => ({ ...input, ...metadata })
);
