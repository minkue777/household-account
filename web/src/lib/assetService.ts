import type { OptimisticEntityProjection } from '@/platform/read-model/optimisticEntityProjection';
import type { PortfolioCommandConfirmation, PortfolioMutationResult } from '@/platform/functions-api/portfolioCommandResult';
import {
  collection,
  collectionGroup,
  query,
  where,
  onSnapshot,
  getDocs,
  DocumentData,
  db,
  timestampToDate,
} from '@/platform/read-model/firestoreReadModel';
import {
  Asset,
  AssetInput,
  AssetType,
  CryptoHolding,
  CryptoHoldingInput,
  StockHolding,
  StockHoldingInput,
  isGoldEtfSubType,
} from '@/types/asset';
import { getClientSessionScope, requireClientSessionScope, type ClientSessionScope } from '@/composition/clientSessionScope';
import { portfolioCommands } from '@/features/portfolio/application/portfolioCommands';
import {
  cryptoHoldingOptimisticProjection,
  portfolioOptimisticProjection,
  stockHoldingOptimisticProjection,
} from '@/features/portfolio/application/portfolioOptimisticProjection';
import { createHouseholdCommandId } from '@/platform/functions-api/householdCommandClient';
import { registerClientSessionReset } from '@/composition/clientSessionResetRegistry';
import { sumSignedBalancesByAssetType } from './assets/assetMath';
import {
  calculateHoldingCostBasis,
  calculateHoldingValue,
} from './assets/holdingValuation';

const ASSET_SUB_TYPE_LABELS: Readonly<Record<string, string>> = {
  deposit: '예금', installment: '적금', insurance: '보험',
  physical: '실물', stock: '주식', credit: '신용대출', mortgage: '주택담보대출', jeonse: '전세대출',
};

function householdPositions(householdId: string, positionKind: 'stock' | 'crypto') {
  return query(collectionGroup(db, 'positions'),
    where('householdId', '==', householdId),
    where('positionKind', '==', positionKind),
    where('lifecycleState', '==', 'active'));
}

function portfolioDocumentDate(value: unknown): Date {
  const timestamp = timestampToDate(value);
  if (timestamp) return timestamp;
  const parsed = typeof value === 'string' ? new Date(value) : undefined;
  return parsed && Number.isFinite(parsed.getTime()) ? parsed : new Date(0);
}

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

function confirmedAsset(result: PortfolioMutationResult, base: Asset, version: number, generation: number) {
  return confirmedEntity(result.confirmation, result.confirmation?.assets.find(asset => asset.assetId === base.id),
    base, version, generation, assetAuthoritativeStates, mapAssetData);
}

function confirmedStock(result: PortfolioMutationResult, base: StockHolding, version: number, generation: number) {
  return confirmedEntity(result.confirmation, result.confirmation?.positions.find(position => position.positionId === base.id && position.assetId === base.assetId && position.positionKind === 'stock'),
    base, version, generation, stockAuthoritativeStates, mapStockData);
}

function confirmedCrypto(result: PortfolioMutationResult, base: CryptoHolding, version: number, generation: number) {
  return confirmedEntity(result.confirmation, result.confirmation?.positions.find(position => position.positionId === base.id && position.assetId === base.assetId && position.positionKind === 'crypto'),
    base, version, generation, cryptoAuthoritativeStates, mapCryptoData);
}

function recordConfirmationAssets(confirmation: PortfolioCommandConfirmation | undefined, householdId: string): void {
  if (!confirmation) return;
  for (const view of confirmation.assets) {
    const base = portfolioOptimisticProjection.current(view.assetId);
    if (!base || view.householdId !== householdId || view.lifecycleState !== 'active') continue;
    getOrCreateAuthoritativeState(assetAuthoritativeStates, householdId);
    recordCommandFloor(assetAuthoritativeStates, householdId,
      mapAssetData(view.assetId, { ...view, createdAt: base.createdAt, updatedAt: base.updatedAt }));
  }
}

const assetUpdateTails = new Map<string, Promise<void>>();
const stockMutationTails = new Map<string, Promise<void>>();
const cryptoMutationTails = new Map<string, Promise<void>>();
let assetUpdateQueueGeneration = 0;
const ASSET_AUTHORITATIVE_WAIT_TIMEOUT_MS = 20_000;

interface VersionedPortfolioEntity {
  readonly id: string;
  readonly aggregateVersion: number;
}

interface AuthoritativeWaiter<Entity extends VersionedPortfolioEntity> {
  readonly entityId: string;
  readonly minimumVersionExclusive?: number;
  readonly resolve: (entity: Entity) => void;
  readonly reject: (error: Error) => void;
  readonly timeoutId: ReturnType<typeof setTimeout>;
}

type AuthoritativeSubscriptionStatus = 'pending' | 'ready' | 'failed';

interface AuthoritativeState<Entity extends VersionedPortfolioEntity> {
  readonly generation: number;
  readonly serverEntities: Map<string, Entity>;
  readonly commandFloors: Map<string, Entity>;
  readonly startupEntities: Map<string, Entity>;
  readonly waiters: Set<AuthoritativeWaiter<Entity>>;
  readonly subscriptions: Map<number, AuthoritativeSubscriptionStatus>;
  failureCode?: string;
  ready: boolean;
}

const assetAuthoritativeStates = new Map<string, AuthoritativeState<Asset>>();
const stockAuthoritativeStates =
  new Map<string, AuthoritativeState<StockHolding>>();
const cryptoAuthoritativeStates =
  new Map<string, AuthoritativeState<CryptoHolding>>();
let nextAuthoritativeSubscriptionId = 1;

function rejectAuthoritativeWaiters<Entity extends VersionedPortfolioEntity>(
  state: AuthoritativeState<Entity>,
  code: string
): void {
  const error = new Error(code);
  state.waiters.forEach((waiter) => {
    clearTimeout(waiter.timeoutId);
    waiter.reject(error);
  });
  state.waiters.clear();
}

registerClientSessionReset(() => {
  function resetStates<Entity extends VersionedPortfolioEntity>(
    states: Map<string, AuthoritativeState<Entity>>
  ): void {
    states.forEach((state) => {
      rejectAuthoritativeWaiters(state, 'CLIENT_SESSION_RESET');
    });
    states.clear();
  }
  resetStates(assetAuthoritativeStates);
  resetStates(stockAuthoritativeStates);
  resetStates(cryptoAuthoritativeStates);
  assetUpdateQueueGeneration += 1;
  assetUpdateTails.clear();
  stockMutationTails.clear();
  cryptoMutationTails.clear();
});

/**
 * 현재 가구 키 가져오기
 */
function getHouseholdId(): string {
  return requireClientSessionScope().householdId;
}

function valuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (left instanceof Date && right instanceof Date) {
    return left.getTime() === right.getTime();
  }
  if (
    typeof left === 'object' && left !== null
    && typeof right === 'object' && right !== null
  ) {
    return JSON.stringify(left) === JSON.stringify(right);
  }
  return false;
}

function hasPatchChanges<Entity extends object>(current: Entity, patch: Partial<Entity>): boolean {
  const currentRecord = current as Record<string, unknown>;
  return Object.entries(patch).some(([key, value]) => !valuesEqual(currentRecord[key], value));
}

function changedPatch<Entity extends object>(
  current: Entity,
  patch: Partial<Entity>
): Partial<Entity> {
  const currentRecord = current as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(patch).filter(
      ([key, value]) => !valuesEqual(currentRecord[key], value)
    )
  ) as Partial<Entity>;
}

/**
 * A form can stay open while the authoritative read model advances in the
 * background. Only values that differ both from the frozen edit base and from
 * the current projection are actual user intent. This keeps system-updated
 * fields out of a stale form submission without hiding a real user edit.
 */
function intendedPatch<Entity extends object>(
  editBase: Entity,
  current: Entity,
  submitted: Partial<Entity>
): Partial<Entity> {
  return changedPatch(current, changedPatch(editBase, submitted));
}

function assetConflictPatch(
  editBase: Asset,
  submittedPatch: Partial<Asset>
): Partial<Asset> {
  const isPhysicalGold =
    (submittedPatch.type ?? editBase.type) === 'gold'
    && !isGoldEtfSubType(submittedPatch.subType ?? editBase.subType);
  const quantityWasEdited =
    Object.prototype.hasOwnProperty.call(submittedPatch, 'quantity');
  if (!isPhysicalGold || !quantityWasEdited) {
    return submittedPatch;
  }

  // Physical-gold balance is derived from quantity and the latest quote. A
  // quote refresh may legitimately change currentBalance while the modal is
  // open; quantity remains the user's conflict-bearing input.
  const { currentBalance: _derivedBalance, ...conflictPatch } = submittedPatch;
  return conflictPatch;
}

function intendedAssetPatch(
  editBase: Asset,
  current: Asset,
  submitted: Partial<Asset>
): Partial<Asset> {
  const patch = intendedPatch(editBase, current, submitted);
  const isPhysicalGold =
    (patch.type ?? submitted.type ?? editBase.type) === 'gold'
    && !isGoldEtfSubType(patch.subType ?? submitted.subType ?? editBase.subType);
  const quantityWasEdited = Object.prototype.hasOwnProperty.call(
    patch,
    'quantity'
  );
  if (!isPhysicalGold || quantityWasEdited) {
    return patch;
  }

  // currentBalance is not an independently editable field for physical gold.
  // If quantity did not change, a balance difference came from a quote refresh.
  const { currentBalance: _derivedBalance, ...userPatch } = patch;
  return userPatch;
}

function createAuthoritativeState<
  Entity extends VersionedPortfolioEntity,
>(): AuthoritativeState<Entity> {
  return {
    generation: assetUpdateQueueGeneration,
    serverEntities: new Map(),
    commandFloors: new Map(),
    startupEntities: new Map(),
    waiters: new Set(),
    subscriptions: new Map(),
    ready: false,
  };
}

function getOrCreateAuthoritativeState<
  Entity extends VersionedPortfolioEntity,
>(
  states: Map<string, AuthoritativeState<Entity>>,
  householdId: string
): AuthoritativeState<Entity> {
  const existing = states.get(householdId);
  if (existing?.generation === assetUpdateQueueGeneration) return existing;

  const created = createAuthoritativeState<Entity>();
  states.set(householdId, created);
  return created;
}

function authoritativeEntity<Entity extends VersionedPortfolioEntity>(
  state: AuthoritativeState<Entity>,
  entityId: string
): Entity | undefined {
  const serverEntity = state.serverEntities.get(entityId);
  const commandFloor = state.commandFloors.get(entityId);
  if (!serverEntity) return commandFloor;
  if (!commandFloor) return serverEntity;
  return commandFloor.aggregateVersion > serverEntity.aggregateVersion
    ? commandFloor
    : serverEntity;
}

function resolveAuthoritativeWaiters<Entity extends VersionedPortfolioEntity>(
  state: AuthoritativeState<Entity>
): void {
  state.waiters.forEach((waiter) => {
    const entity = authoritativeEntity(state, waiter.entityId);
    if (
      entity
      && (
        waiter.minimumVersionExclusive === undefined
        || entity.aggregateVersion > waiter.minimumVersionExclusive
      )
    ) {
      clearTimeout(waiter.timeoutId);
      waiter.resolve(entity);
      state.waiters.delete(waiter);
    } else if (
      entity === undefined
      && waiter.minimumVersionExclusive === undefined
    ) {
      clearTimeout(waiter.timeoutId);
      waiter.reject(new Error('ASSET_VERSION_MISMATCH'));
      state.waiters.delete(waiter);
    }
  });
}

function publishAuthoritativeEntities<Entity extends VersionedPortfolioEntity>(
  state: AuthoritativeState<Entity>,
  subscriptionId: number,
  entities: readonly Entity[]
): void {
  state.serverEntities.clear();
  entities.forEach((entity) => state.serverEntities.set(entity.id, entity));
  state.commandFloors.forEach((floor, entityId) => {
    const serverEntity = state.serverEntities.get(entityId);
    if (
      serverEntity !== undefined
      && serverEntity.aggregateVersion >= floor.aggregateVersion
    ) {
      state.commandFloors.delete(entityId);
    }
  });
  state.subscriptions.set(subscriptionId, 'ready');
  state.failureCode = undefined;
  state.ready = true;
  resolveAuthoritativeWaiters(state);
}

function waitForAuthoritativeEntity<Entity extends VersionedPortfolioEntity>(
  state: AuthoritativeState<Entity>,
  entityId: string,
  queueGeneration: number,
  minimumVersionExclusive?: number
): Promise<Entity> {
  if (
    queueGeneration !== assetUpdateQueueGeneration
    || state.generation !== queueGeneration
  ) {
    return Promise.reject(new Error('CLIENT_SESSION_RESET'));
  }
  const commandFloor = state.commandFloors.get(entityId);
  if (commandFloor !== undefined || state.ready) {
    const entity = authoritativeEntity(state, entityId);
    if (
      entity
      && (
        minimumVersionExclusive === undefined
        || entity.aggregateVersion > minimumVersionExclusive
      )
    ) {
      return Promise.resolve(entity);
    }
    if (entity === undefined && minimumVersionExclusive === undefined) {
      return Promise.reject(new Error('ASSET_VERSION_MISMATCH'));
    }
  }
  if (state.failureCode !== undefined) {
    return Promise.reject(new Error(state.failureCode));
  }

  return new Promise<Entity>((resolve, reject) => {
    const waiter: AuthoritativeWaiter<Entity> = {
      entityId,
      ...(minimumVersionExclusive === undefined
        ? {}
        : { minimumVersionExclusive }),
      resolve,
      reject,
      timeoutId: setTimeout(() => {
        state.waiters.delete(waiter);
        reject(new Error('ASSET_AUTHORITATIVE_READ_TIMEOUT'));
      }, ASSET_AUTHORITATIVE_WAIT_TIMEOUT_MS),
    };
    state.waiters.add(waiter);
  });
}

function changedFieldsStillMatch<Entity extends VersionedPortfolioEntity>(
  original: Entity,
  fresh: Entity,
  patch: Partial<Entity>
): boolean {
  const originalRecord = original as unknown as Record<string, unknown>;
  const freshRecord = fresh as unknown as Record<string, unknown>;
  return Object.keys(patch).every((key) =>
    valuesEqual(originalRecord[key], freshRecord[key])
  );
}

function recordCommandFloor<Entity extends VersionedPortfolioEntity>(
  states: Map<string, AuthoritativeState<Entity>>,
  householdId: string,
  entity: Entity
): void {
  const state = states.get(householdId);
  if (
    state === undefined
    || state.generation !== assetUpdateQueueGeneration
  ) return;

  const existing = state.commandFloors.get(entity.id);
  const currentAuthority = authoritativeEntity(state, entity.id);
  if (
    currentAuthority !== undefined
    && currentAuthority.aggregateVersion > entity.aggregateVersion
  ) {
    return;
  }
  if (
    existing === undefined
    || existing.aggregateVersion <= entity.aggregateVersion
  ) {
    state.commandFloors.set(entity.id, entity);
  }
}

function startupEntityKey(entityId: string, aggregateVersion: number): string {
  return `${entityId}:${aggregateVersion}`;
}

function captureStartupEntities<Entity extends VersionedPortfolioEntity>(
  state: AuthoritativeState<Entity>,
  entities: readonly Entity[]
): void {
  if (state.ready) return;
  entities.forEach((entity) => {
    state.startupEntities.set(
      startupEntityKey(entity.id, entity.aggregateVersion),
      entity
    );
  });
}

function capturedStartupEntity<Entity extends VersionedPortfolioEntity>(
  state: AuthoritativeState<Entity> | undefined,
  entityId: string,
  aggregateVersion: number
): Entity | undefined {
  return state?.startupEntities.get(
    startupEntityKey(entityId, aggregateVersion)
  );
}

function hasNewerAuthoritativeEntity<Entity extends VersionedPortfolioEntity>(
  state: AuthoritativeState<Entity> | undefined,
  entityId: string,
  aggregateVersion: number
): boolean {
  const entity = state === undefined
    ? undefined
    : authoritativeEntity(state, entityId);
  return entity !== undefined && entity.aggregateVersion > aggregateVersion;
}

function registerAuthoritativeSubscription<
  Entity extends VersionedPortfolioEntity,
>(
  state: AuthoritativeState<Entity>
): number {
  if (state.subscriptions.size === 0) {
    state.ready = false;
    state.failureCode = undefined;
    state.startupEntities.clear();
  }
  const subscriptionId = nextAuthoritativeSubscriptionId++;
  state.subscriptions.set(subscriptionId, 'pending');
  return subscriptionId;
}

function failAuthoritativeSubscription<Entity extends VersionedPortfolioEntity>(
  state: AuthoritativeState<Entity>,
  subscriptionId: number,
  code: string
): void {
  if (!state.subscriptions.has(subscriptionId)) return;
  state.subscriptions.set(subscriptionId, 'failed');

  const hasViableSubscription = Array.from(state.subscriptions.values())
    .some((status) => status !== 'failed');
  if (!hasViableSubscription) {
    state.failureCode = code;
    rejectAuthoritativeWaiters(state, code);
  }
}

function unregisterAuthoritativeSubscription<
  Entity extends VersionedPortfolioEntity,
>(
  state: AuthoritativeState<Entity>,
  subscriptionId: number
): void {
  state.subscriptions.delete(subscriptionId);
  if (state.subscriptions.size === 0) {
    // React effect 재연결 사이의 짧은 listener 공백에서 진행 중인 저장을
    // 취소하지 않습니다. 새 구독이 붙지 않으면 개별 waiter deadline이 종료합니다.
    state.ready = false;
    state.failureCode = undefined;
  }
}

function sameEntityContent<Entity extends VersionedPortfolioEntity>(
  left: Entity,
  right: Entity
): boolean {
  const leftRecord = left as unknown as Record<string, unknown>;
  const rightRecord = right as unknown as Record<string, unknown>;
  const keys = new Set(Object.keys(leftRecord));
  keys.delete('aggregateVersion');
  keys.delete('updatedAt');
  return Array.from(keys).every((key) =>
    valuesEqual(leftRecord[key], rightRecord[key])
  );
}

function sameAssetContent(left: Asset, right: Asset): boolean {
  if (left.ownerRef === undefined || right.ownerRef === undefined) {
    return sameEntityContent(left, right);
  }
  // Display names are joined from profiles; ownerRef is the persisted identity.
  return sameEntityContent({ ...left, owner: undefined }, { ...right, owner: undefined });
}

function commandErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return undefined;
  }
  return typeof error.code === 'string' ? error.code : undefined;
}

function isAssetVersionMismatch(error: unknown): boolean {
  return commandErrorCode(error) === 'ASSET_VERSION_MISMATCH';
}

function isPositionVersionMismatch(error: unknown): boolean {
  return commandErrorCode(error) === 'POSITION_VERSION_MISMATCH';
}

/**
 * Firestore 문서를 Asset 객체로 변환
 */
function mapAssetData(id: string, data: DocumentData): Asset {
  const automation = data.automation ?? {};
  return {
    id,
    aggregateVersion:
      Number.isSafeInteger(data.aggregateVersion) && data.aggregateVersion > 0
        ? data.aggregateVersion
        : 1,
    householdId: data.householdId,
    name: data.name,
    type: data.type,
    subType: ASSET_SUB_TYPE_LABELS[data.subType] ?? data.subType,
    owner: data.ownerRef?.kind === 'household' ? '가구' : undefined,
    ownerRef:
      data.ownerRef?.kind === 'household'
        ? { kind: 'household' }
        : data.ownerRef?.kind === 'profile' && typeof data.ownerRef.profileId === 'string'
          ? { kind: 'profile', profileId: data.ownerRef.profileId }
          : undefined,
    currentBalance: data.currentBalance || 0,
    recurringContributionAmount: automation.recurringContributionAmount || 0,
    recurringContributionDay: automation.recurringContributionDay || 0,
    lastAutoContributionMonth: automation.lastAutoContributionMonth || '',
    loanInterestRate: automation.loanInterestRate || 0,
    loanRepaymentMethod: automation.loanRepaymentMethod || '',
    loanMonthlyPaymentAmount: automation.loanMonthlyPaymentAmount || 0,
    loanPaymentDay: automation.loanPaymentDay || 0,
    lastAutoRepaymentMonth: automation.lastAutoRepaymentMonth || '',
    costBasis: data.costBasis,
    initialInvestment: data.initialInvestment,
    currency: data.currency || 'KRW',
    memo: data.memo,
    icon: data.icon,
    color: data.color,
    isActive: data.lifecycleState === 'active',
    order: data.order || 0,
    stockCode: data.stockCode,
    quantity: data.quantity,
    createdAt: portfolioDocumentDate(data.createdAt),
    updatedAt: portfolioDocumentDate(data.updatedAt),
  };
}

function extractPhysicalGoldQuantity(asset: Pick<Asset, 'quantity' | 'memo'>): number {
  if (typeof asset.quantity === 'number' && Number.isFinite(asset.quantity) && asset.quantity > 0) {
    return asset.quantity;
  }

  const match = asset.memo?.match(/(\d+(?:\.\d+)?)\s*돈/);
  if (!match) {
    return 0;
  }

  const parsed = parseFloat(match[1]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * 자산 추가
 */
export async function addAsset(
  input: AssetInput,
  commandId = createHouseholdCommandId('portfolio-create'),
  draftSession?: ClientSessionScope,
): Promise<string> {
  if (draftSession && draftSession !== getClientSessionScope()) throw new Error('CLIENT_SESSION_RESET');
  const householdId = getHouseholdId();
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
  const householdId = getHouseholdId();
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
  if (!hasPatchChanges(current, effectivePatch)) return;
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
      const shouldUseAuthoritativeBase =
        authoritativeState !== undefined
        && (
          previousUpdate !== undefined
          || capturedStartupBase !== undefined
          || !authoritativeState.ready
          || hasNewerAuthoritativeEntity(
            authoritativeState,
            id,
            expectedVersion
          )
        );
      if (shouldUseAuthoritativeBase && authoritativeState !== undefined) {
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
          effectivePatch,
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
          effectivePatch,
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

  assetUpdateTails.set(id, pendingUpdate);
  const clearTail = () => {
    if (assetUpdateTails.get(id) === pendingUpdate) {
      assetUpdateTails.delete(id);
    }
  };
  void pendingUpdate.then(clearTail, clearTail);
  await pendingUpdate;
}

/**
 * 자산 순서 일괄 업데이트
 */
export async function updateAssetOrders(assetOrders: { id: string; order: number }[]): Promise<void> {
  const normalized = assetOrders.map(({ id }, order) => ({ id, order }));
  const householdId = getHouseholdId();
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

  normalized.forEach(({ id }) => assetUpdateTails.set(id, pendingReorder));
  const clearTails = () => {
    normalized.forEach(({ id }) => {
      if (assetUpdateTails.get(id) === pendingReorder) {
        assetUpdateTails.delete(id);
      }
    });
  };
  void pendingReorder.then(clearTails, clearTails);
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
  const householdId = getHouseholdId();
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
      if (
        authoritativeState !== undefined
        && (
          previousMutation !== undefined
          || capturedStartupBase !== undefined
          || !authoritativeState.ready
          || hasNewerAuthoritativeEntity(
            authoritativeState,
            id,
            expectedVersion
          )
        )
      ) {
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

  assetUpdateTails.set(id, pendingDelete);
  const clearTail = () => {
    if (assetUpdateTails.get(id) === pendingDelete) {
      assetUpdateTails.delete(id);
    }
  };
  void pendingDelete.then(clearTail, clearTail);
  await pendingDelete;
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
  const householdId = getHouseholdId();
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

// ============================================
// 주식 보유 종목 관련 함수
// ============================================

/**
 * Firestore 문서를 StockHolding 객체로 변환
 */
function mapStockData(id: string, data: DocumentData): StockHolding {
  return {
    id,
    aggregateVersion:
      Number.isSafeInteger(data.aggregateVersion) && data.aggregateVersion > 0
        ? data.aggregateVersion
        : 1,
    assetId: data.assetId,
    householdId: data.householdId,
    holdingType: data.holdingType || 'stock',
    stockCode: data.instrumentCode || '',
    stockName: data.instrumentName,
    market:
      data.market === 'KRX' ||
      data.market === 'US' ||
      data.market === 'KOFIA_FUND'
        ? data.market
        : 'UNRESOLVED',
    quantity: data.quantity ?? 0,
    avgPrice: data.averagePriceInWon,
    currentPrice: data.lastQuote?.priceInWon,
    instrumentType: data.instrumentType,
    priceScale: data.priceScale,
    quoteAsOf: data.quoteAsOf,
    createdAt: portfolioDocumentDate(data.createdAt),
    updatedAt: portfolioDocumentDate(data.updatedAt),
  };
}

function mapCryptoData(id: string, data: DocumentData): CryptoHolding {
  return {
    id,
    aggregateVersion:
      Number.isSafeInteger(data.aggregateVersion) && data.aggregateVersion > 0
        ? data.aggregateVersion
        : 1,
    assetId: data.assetId,
    householdId: data.householdId,
    marketCode: data.instrumentCode,
    coinName: data.instrumentName,
    quantity: data.quantity,
    avgPrice: data.averagePriceInWon,
    currentPrice: data.lastQuote?.priceInWon,
    createdAt: portfolioDocumentDate(data.createdAt),
    updatedAt: portfolioDocumentDate(data.updatedAt),
  };
}

/**
 * 주식 보유 종목 추가
 */
function assetVersionForPositionCommand(assetId: string): number {
  const state = assetAuthoritativeStates.get(getHouseholdId());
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

export async function addStockHolding(input: StockHoldingInput, attempt: PositionCreateAttempt = {}): Promise<string> {
  const householdId = getHouseholdId();
  const generation = assetUpdateQueueGeneration;
  const { commandId, assetVersion } = positionCreateRequest(attempt, input.assetId, householdId);
  const positionId = `position-${householdId}-${commandId}`;
  const now = new Date();
  const optimisticHolding: StockHolding = {
    ...input,
    id: positionId,
    aggregateVersion: 1,
    householdId,
    holdingType: input.holdingType ?? 'stock',
    createdAt: now,
    updatedAt: now,
  };
  const mutationId = stockHoldingOptimisticProjection.current(positionId) ? undefined : stockHoldingOptimisticProjection.beginCreate(optimisticHolding);
  try {
    const result = await portfolioCommands.addPosition(
      householdId,
      'stock',
      input,
      commandId,
      assetVersion
    );
    if (result.positionId !== positionId) throw new Error('POSITION_ID_CONTRACT_MISMATCH');
    if (generation !== assetUpdateQueueGeneration) throw new Error('CLIENT_SESSION_RESET');
    const canonical = await confirmedStock(result, optimisticHolding, 0, generation);
    if (generation !== assetUpdateQueueGeneration) throw new Error('CLIENT_SESSION_RESET');
    recordConfirmationAssets(result.confirmation, householdId);
    if (mutationId) stockHoldingOptimisticProjection.commitCreate(mutationId, canonical);
    return result.positionId;
  } catch (error) {
    if (isAssetVersionMismatch(error)) delete attempt.request;
    if (mutationId) stockHoldingOptimisticProjection.rollback(mutationId);
    throw error;
  }
}

export async function addCryptoHolding(input: CryptoHoldingInput, attempt: PositionCreateAttempt = {}): Promise<string> {
  const householdId = getHouseholdId();
  const generation = assetUpdateQueueGeneration;
  const { commandId, assetVersion } = positionCreateRequest(attempt, input.assetId, householdId);
  const positionId = `position-${householdId}-${commandId}`;
  const now = new Date();
  const optimisticHolding: CryptoHolding = {
    ...input,
    id: positionId,
    aggregateVersion: 1,
    householdId,
    createdAt: now,
    updatedAt: now,
  };
  const mutationId = cryptoHoldingOptimisticProjection.current(positionId) ? undefined : cryptoHoldingOptimisticProjection.beginCreate(optimisticHolding);
  try {
    const result = await portfolioCommands.addPosition(
      householdId,
      'crypto',
      input,
      commandId,
      assetVersion
    );
    if (result.positionId !== positionId) throw new Error('POSITION_ID_CONTRACT_MISMATCH');
    if (generation !== assetUpdateQueueGeneration) throw new Error('CLIENT_SESSION_RESET');
    const canonical = await confirmedCrypto(result, optimisticHolding, 0, generation);
    if (generation !== assetUpdateQueueGeneration) throw new Error('CLIENT_SESSION_RESET');
    recordConfirmationAssets(result.confirmation, householdId);
    if (mutationId) cryptoHoldingOptimisticProjection.commitCreate(mutationId, canonical);
    return result.positionId;
  } catch (error) {
    if (isAssetVersionMismatch(error)) delete attempt.request;
    if (mutationId) cryptoHoldingOptimisticProjection.rollback(mutationId);
    throw error;
  }
}

function positionMutations<T extends StockHolding | CryptoHolding>(
  kind: 'stock' | 'crypto',
  projection: OptimisticEntityProjection<T>,
  states: Map<string, AuthoritativeState<T>>,
  tails: Map<string, Promise<void>>,
  readConfirmedHolding: (result: PortfolioMutationResult, base: T, version: number, generation: number) => Promise<T>,
) {
  async function save(id: string, assetId: string, expectedVersion: number, editBase?: T, changes?: Partial<T>) {
    const current = projection.current(id);
    if (!current) throw new Error(kind === 'stock' ? 'STOCK_POSITION_READ_MODEL_REQUIRED' : 'CRYPTO_POSITION_READ_MODEL_REQUIRED');
    if (current.assetId !== assetId) throw new Error('ASSET_SCOPE_MISMATCH');
    const householdId = getHouseholdId();
    const generation = assetUpdateQueueGeneration;
    const previous = tails.get(id);
    const state = states.get(householdId);
    const startupBase = capturedStartupEntity(state, id, expectedVersion);
    const base = editBase?.id === id && editBase.aggregateVersion === expectedVersion
      ? editBase : startupBase ?? current;
    const patch = changes === undefined ? undefined : intendedPatch(base, current, changes);
    if (patch && !hasPatchChanges(current, patch)) return;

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
      if (state && (previous || startupBase || !state.ready || hasNewerAuthoritativeEntity(state, id, expectedVersion))) {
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
    update: (id: string, assetId: string, changes: Partial<T>, expectedVersion: number, editBase?: T) =>
      save(id, assetId, expectedVersion, editBase, changes),
    remove: (id: string, assetId: string, expectedVersion: number, editBase?: T) =>
      save(id, assetId, expectedVersion, editBase),
  };
}

export const { update: updateStockHolding, remove: deleteStockHolding } = positionMutations(
  'stock', stockHoldingOptimisticProjection, stockAuthoritativeStates, stockMutationTails, confirmedStock
);
export const { update: updateCryptoHolding, remove: deleteCryptoHolding } = positionMutations(
  'crypto', cryptoHoldingOptimisticProjection, cryptoAuthoritativeStates, cryptoMutationTails, confirmedCrypto
);

/**
 * 현재 가구의 모든 주식 보유 종목 실시간 구독
 */
export function subscribeToHouseholdStockHoldings(
  callback: (holdings: StockHolding[]) => void,
  onError?: (error: unknown) => void
): () => void {
  let active = true;
  const householdId = getHouseholdId();
  const queueGeneration = assetUpdateQueueGeneration;
  const authoritativeState = getOrCreateAuthoritativeState(
    stockAuthoritativeStates,
    householdId
  );
  const subscriptionId =
    registerAuthoritativeSubscription(authoritativeState);
  let capturingRetainedSnapshot = true;
  const projection = stockHoldingOptimisticProjection.subscribe(
    (holdings) => {
      if (capturingRetainedSnapshot) {
        captureStartupEntities(authoritativeState, holdings);
      }
      callback(holdings);
    },
    (holding) => holding.householdId === householdId,
    `stock-holdings:${householdId}`
  );
  capturingRetainedSnapshot = false;

  const q = householdPositions(householdId, 'stock');

  let unsubscribe: () => void;
  try { unsubscribe = onSnapshot(
    q,
    { includeMetadataChanges: true },
    (snapshot) => {
      if (
        !active || queueGeneration !== assetUpdateQueueGeneration
        || stockAuthoritativeStates.get(householdId) !== authoritativeState
      ) return;
      const holdings = snapshot.docs.map(document => mapStockData(document.id, document.data()));
      holdings.sort((a, b) => a.stockName.localeCompare(b.stockName));
      if (snapshot.metadata.fromCache) {
        captureStartupEntities(authoritativeState, holdings);
      } else {
        publishAuthoritativeEntities(
          authoritativeState,
          subscriptionId,
          holdings
        );
      }
      projection.publish(holdings, snapshot.metadata.fromCache ? 'cache' : 'server');
    },
    (error) => {
      if (!active || queueGeneration !== assetUpdateQueueGeneration
        || stockAuthoritativeStates.get(householdId) !== authoritativeState) return;
      console.error('보유 종목 구독 오류:', error);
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
      queueGeneration === assetUpdateQueueGeneration
      && stockAuthoritativeStates.get(householdId) === authoritativeState
    ) {
      unregisterAuthoritativeSubscription(
        authoritativeState,
        subscriptionId
      );
    }
  };
}

/**
 * 현재 가구의 모든 코인 보유 종목 실시간 구독
 */
export function subscribeToHouseholdCryptoHoldings(
  callback: (holdings: CryptoHolding[]) => void,
  onError?: (error: unknown) => void
): () => void {
  let active = true;
  const householdId = getHouseholdId();
  const queueGeneration = assetUpdateQueueGeneration;
  const authoritativeState = getOrCreateAuthoritativeState(
    cryptoAuthoritativeStates,
    householdId
  );
  const subscriptionId =
    registerAuthoritativeSubscription(authoritativeState);
  let capturingRetainedSnapshot = true;
  const projection = cryptoHoldingOptimisticProjection.subscribe(
    (holdings) => {
      if (capturingRetainedSnapshot) {
        captureStartupEntities(authoritativeState, holdings);
      }
      callback(holdings);
    },
    (holding) => holding.householdId === householdId,
    `crypto-holdings:${householdId}`
  );
  capturingRetainedSnapshot = false;

  const q = householdPositions(householdId, 'crypto');

  let unsubscribe: () => void;
  try { unsubscribe = onSnapshot(
    q,
    { includeMetadataChanges: true },
    (snapshot) => {
      if (
        !active || queueGeneration !== assetUpdateQueueGeneration
        || cryptoAuthoritativeStates.get(householdId) !== authoritativeState
      ) return;
      const holdings = snapshot.docs.map(document => mapCryptoData(document.id, document.data()));
      holdings.sort((a, b) => a.coinName.localeCompare(b.coinName));
      if (snapshot.metadata.fromCache) {
        captureStartupEntities(authoritativeState, holdings);
      } else {
        publishAuthoritativeEntities(
          authoritativeState,
          subscriptionId,
          holdings
        );
      }
      projection.publish(holdings, snapshot.metadata.fromCache ? 'cache' : 'server');
    },
    (error) => {
      if (!active || queueGeneration !== assetUpdateQueueGeneration
        || cryptoAuthoritativeStates.get(householdId) !== authoritativeState) return;
      console.error('코인 보유내역 구독 오류:', error);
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
      queueGeneration === assetUpdateQueueGeneration
      && cryptoAuthoritativeStates.get(householdId) === authoritativeState
    ) {
      unregisterAuthoritativeSubscription(
        authoritativeState,
        subscriptionId
      );
    }
  };
}

export { getDividendSnapshot, getDividendEventsByYear } from '@/platform/reporting/dividendRecords';
export type { DividendEventRecord, DividendSnapshotData, DividendSnapshotEventRecord } from '@/platform/reporting/dividendRecords';

/**
 * 모든 주식 보유 종목 조회 (배당금 계산용)
 */
export async function getAllStockHoldings(): Promise<StockHolding[]> {
  const householdId = getHouseholdId();

  const q = householdPositions(householdId, 'stock');

  const snapshot = await getDocs(q);
  return snapshot.docs.map(document => mapStockData(document.id, document.data()));
}

const refreshAllMarketValuesInFlight = new Map<string, Promise<void>>();

export function refreshAllMarketValues(): Promise<void> {
  const householdId = getHouseholdId();
  const existing = refreshAllMarketValuesInFlight.get(householdId);
  if (existing) return existing;

  const inFlight = portfolioCommands
    .refreshMarketValues(householdId, 'all')
    .then(() => undefined)
    .finally(() => {
      if (refreshAllMarketValuesInFlight.get(householdId) === inFlight) {
        refreshAllMarketValuesInFlight.delete(householdId);
      }
    });
  refreshAllMarketValuesInFlight.set(householdId, inFlight);
  return inFlight;
}

export async function refreshAssetMarketValues(
  assetId: string,
  assetClass: 'stock' | 'crypto' | 'physical-gold'
): Promise<void> {
  await portfolioCommands.refreshMarketValues(getHouseholdId(), assetClass, assetId);
}
