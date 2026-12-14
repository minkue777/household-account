import { portfolioOptimisticProjection } from '@/features/portfolio/application/portfolioOptimisticProjection';
import type { PortfolioCommandConfirmation, PortfolioMutationResult } from '@/platform/functions-api/portfolioCommandResult';
import type { DocumentData } from '@/platform/read-model/firestoreReadModel';
import type { Asset, CryptoHolding, StockHolding } from '@/types/asset';
import {
  assetAuthoritativeStates, assetUpdateQueueGeneration, cryptoAuthoritativeStates,
  getOrCreateAuthoritativeState, recordCommandFloor, stockAuthoritativeStates,
  waitForAuthoritativeEntity, type AuthoritativeState, type VersionedPortfolioEntity,
} from './portfolioAuthority';
import { mapAssetData, mapCryptoData, mapStockData } from './portfolioDocuments';

async function confirmedEntity<Entity extends VersionedPortfolioEntity & { householdId: string; createdAt: Date; updatedAt: Date }>(
  confirmation: PortfolioCommandConfirmation | undefined,
  view: DocumentData | undefined,
  base: Entity,
  expectedVersion: number,
  generation: number,
  states: Map<string, AuthoritativeState<Entity>>,
  map: (id: string, data: DocumentData) => Entity,
): Promise<Entity> {
  if (generation !== assetUpdateQueueGeneration) throw new Error('CLIENT_SESSION_RESET');
  if (confirmation !== undefined) {
    if (confirmation.schemaVersion !== 1 || !view || view.householdId !== base.householdId
      || !Number.isSafeInteger(view.aggregateVersion) || view.aggregateVersion <= expectedVersion) {
      throw new Error('PORTFOLIO_CONFIRMATION_INVALID');
    }
    // Commit Timestamp는 응답에 없다. 마지막 조회/초안의 표시 시각을 유지하고 구독에서 갱신한다.
    return map(base.id, { ...view, createdAt: base.createdAt, updatedAt: base.updatedAt });
  }
  const state = states.get(base.householdId);
  if (!state) throw new Error('PORTFOLIO_AUTHORITATIVE_READ_REQUIRED');
  return waitForAuthoritativeEntity(state, base.id, generation, expectedVersion);
}

export function confirmedAsset(result: PortfolioMutationResult, base: Asset, version: number, generation: number) {
  return confirmedEntity(result.confirmation, result.confirmation?.assets.find(asset => asset.assetId === base.id),
    base, version, generation, assetAuthoritativeStates, mapAssetData);
}

export function confirmedStock(result: PortfolioMutationResult, base: StockHolding, version: number, generation: number) {
  return confirmedEntity(result.confirmation, result.confirmation?.positions.find(position => position.positionId === base.id && position.assetId === base.assetId && position.positionKind === 'stock'),
    base, version, generation, stockAuthoritativeStates, mapStockData);
}

export function confirmedCrypto(result: PortfolioMutationResult, base: CryptoHolding, version: number, generation: number) {
  return confirmedEntity(result.confirmation, result.confirmation?.positions.find(position => position.positionId === base.id && position.assetId === base.assetId && position.positionKind === 'crypto'),
    base, version, generation, cryptoAuthoritativeStates, mapCryptoData);
}

export function recordConfirmationAssets(confirmation: PortfolioCommandConfirmation | undefined, householdId: string): void {
  if (!confirmation) return;
  for (const view of confirmation.assets) {
    const base = portfolioOptimisticProjection.current(view.assetId);
    if (!base || view.householdId !== householdId || view.lifecycleState !== 'active') continue;
    getOrCreateAuthoritativeState(assetAuthoritativeStates, householdId);
    recordCommandFloor(assetAuthoritativeStates, householdId,
      mapAssetData(view.assetId, { ...view, createdAt: base.createdAt, updatedAt: base.updatedAt }));
  }
}
