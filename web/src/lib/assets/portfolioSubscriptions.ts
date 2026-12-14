import { requireClientSessionScope } from '@/composition/clientSessionScope';
import {
  cryptoHoldingOptimisticProjection,
  portfolioOptimisticProjection,
  stockHoldingOptimisticProjection,
} from '@/features/portfolio/application/portfolioOptimisticProjection';
import type { OptimisticEntityProjection } from '@/platform/read-model/optimisticEntityProjection';
import {
  collection,
  collectionGroup,
  query,
  where,
  onSnapshot,
  getDocsFromServer,
  type DocumentData,
  db,
} from '@/platform/read-model/firestoreReadModel';
import type { Asset, CryptoHolding, StockHolding } from '@/types/asset';
import {
  assetAuthoritativeStates, assetUpdateQueueGeneration, captureStartupEntities,
  cryptoAuthoritativeStates, failAuthoritativeSubscription, getOrCreateAuthoritativeState,
  publishAuthoritativeEntities, registerAuthoritativeSubscription, stockAuthoritativeStates,
  unregisterAuthoritativeSubscription, type AuthoritativeState,
} from './portfolioAuthority';
import { mapAssetData, mapCryptoData, mapStockData } from './portfolioDocuments';

function householdPositions(householdId: string, positionKind: 'stock' | 'crypto') {
  return query(collectionGroup(db, 'positions'),
    where('householdId', '==', householdId),
    where('positionKind', '==', positionKind),
    where('lifecycleState', '==', 'active'));
}

/**
 * 자산 목록 실시간 구독
 */
export function subscribeToAssets(
  callback: (assets: Asset[]) => void,
  initialAssets?: readonly Asset[],
  onSourceSnapshot?: (
    assets: readonly Asset[],
    metadata: { fromCache: boolean }
  ) => void,
  onError?: (error: unknown) => void
): () => void {
  let active = true;
  const householdId = requireClientSessionScope().householdId;
  const queueGeneration = assetUpdateQueueGeneration;
  const authoritativeState = getOrCreateAuthoritativeState(
    assetAuthoritativeStates,
    householdId
  );
  const subscriptionId =
    registerAuthoritativeSubscription(authoritativeState);
  captureStartupEntities(authoritativeState, initialAssets ?? []);
  const projection = portfolioOptimisticProjection.subscribe(callback, householdId);
  if (initialAssets !== undefined) {
    projection.publish(initialAssets, 'cache');
  }

  const q = collection(db, 'households', householdId, 'assets');

  let unsubscribe: () => void;
  try { unsubscribe = onSnapshot(
    q,
    { includeMetadataChanges: true },
    (snapshot) => {
      if (
        !active || queueGeneration !== assetUpdateQueueGeneration
        || assetAuthoritativeStates.get(householdId) !== authoritativeState
      ) return;
      const assets = snapshot.docs.map(document => mapAssetData(document.id, document.data()));
      // order 순으로 정렬, 같으면 이름순
      assets.sort((a, b) => {
        if (a.order !== b.order) return a.order - b.order;
        return a.name.localeCompare(b.name);
      });
      if (snapshot.metadata.fromCache) {
        captureStartupEntities(authoritativeState, assets);
      } else {
        publishAuthoritativeEntities(
          authoritativeState,
          subscriptionId,
          assets
        );
      }
      onSourceSnapshot?.(assets, {
        fromCache: snapshot.metadata.fromCache,
      });
      projection.publish(assets, snapshot.metadata.fromCache ? 'cache' : 'server');
    },
    (error) => {
      if (!active || queueGeneration !== assetUpdateQueueGeneration
        || assetAuthoritativeStates.get(householdId) !== authoritativeState) return;
      console.error('자산 구독 오류:', error);
      failAuthoritativeSubscription(authoritativeState, subscriptionId, 'ASSET_AUTHORITATIVE_READ_FAILED');
      onError?.(error);
    }
  ); } catch (error) {
    active = false;
    projection.dispose();
    failAuthoritativeSubscription(authoritativeState, subscriptionId, 'ASSET_AUTHORITATIVE_READ_FAILED');
    unregisterAuthoritativeSubscription(authoritativeState, subscriptionId);
    throw error;
  }

  return () => {
    active = false;
    unsubscribe();
    projection.dispose();
    if (
      queueGeneration !== assetUpdateQueueGeneration
      || assetAuthoritativeStates.get(householdId) !== authoritativeState
    ) return;
    unregisterAuthoritativeSubscription(authoritativeState, subscriptionId);
  };
}

function subscribeToPositions<T extends StockHolding | CryptoHolding>(
  kind: 'stock' | 'crypto',
  states: Map<string, AuthoritativeState<T>>,
  optimistic: OptimisticEntityProjection<T>,
  map: (id: string, data: DocumentData) => T,
  name: (holding: T) => string,
  errorLabel: string,
  callback: (holdings: T[]) => void,
  onError?: (error: unknown) => void,
): () => void {
  const householdId = requireClientSessionScope().householdId;
  const positions = householdPositions(householdId, kind);
  const generation = assetUpdateQueueGeneration;
  const state = getOrCreateAuthoritativeState(states, householdId);
  const subscription = registerAuthoritativeSubscription(state);
  let active = true;
  const isCurrent = () => active && generation === assetUpdateQueueGeneration
    && states.get(householdId) === state;
  let retaining = true;
  const projection = optimistic.subscribe(holdings => {
    if (!isCurrent()) return;
    if (retaining) captureStartupEntities(state, holdings);
    callback(holdings);
  }, holding => holding.householdId === householdId, kind + '-holdings:' + householdId);
  retaining = false;

  let unsubscribe: (() => void) | undefined;
  function dispose() {
    if (!active) return;
    const current = isCurrent();
    active = false;
    unsubscribe?.();
    projection.dispose();
    if (current) unregisterAuthoritativeSubscription(state, subscription);
  }

  try {
    unsubscribe = onSnapshot(positions, { includeMetadataChanges: true }, snapshot => {
      if (!isCurrent()) return;
      const holdings = snapshot.docs.map(document => map(document.id, document.data()));
      holdings.sort((a, b) => name(a).localeCompare(name(b)));
      if (snapshot.metadata.fromCache) captureStartupEntities(state, holdings);
      else publishAuthoritativeEntities(state, subscription, holdings);
      projection.publish(holdings, snapshot.metadata.fromCache ? 'cache' : 'server');
    }, error => {
      if (!isCurrent()) return;
      console.error(errorLabel, error);
      failAuthoritativeSubscription(state, subscription, 'ASSET_AUTHORITATIVE_READ_FAILED');
      onError?.(error);
    });
    return dispose;
  } catch (error) {
    failAuthoritativeSubscription(state, subscription, 'ASSET_AUTHORITATIVE_READ_FAILED');
    dispose();
    throw error;
  }
}

export function subscribeToHouseholdStockHoldings(
  callback: (holdings: StockHolding[]) => void,
  onError?: (error: unknown) => void,
): () => void {
  return subscribeToPositions('stock', stockAuthoritativeStates, stockHoldingOptimisticProjection,
    mapStockData, holding => holding.stockName, '보유 종목 구독 오류:', callback, onError);
}

export function subscribeToHouseholdCryptoHoldings(
  callback: (holdings: CryptoHolding[]) => void,
  onError?: (error: unknown) => void,
): () => void {
  return subscribeToPositions('crypto', cryptoAuthoritativeStates, cryptoHoldingOptimisticProjection,
    mapCryptoData, holding => holding.coinName, '코인 보유내역 구독 오류:', callback, onError);
}

/**
 * 모든 주식 보유 종목 조회 (배당금 계산용)
 */
export async function getAllStockHoldings(): Promise<StockHolding[]> {
  const snapshot = await getDocsFromServer(householdPositions(requireClientSessionScope().householdId, 'stock'));
  return snapshot.docs.map(document => mapStockData(document.id, document.data()));
}
