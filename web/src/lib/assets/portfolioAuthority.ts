import { registerClientSessionReset } from '@/composition/clientSessionResetRegistry';
import type { Asset, CryptoHolding, StockHolding } from '@/types/asset';

export const assetUpdateTails = new Map<string, Promise<void>>();
export const stockMutationTails = new Map<string, Promise<void>>();
export const cryptoMutationTails = new Map<string, Promise<void>>();
export let assetUpdateQueueGeneration = 0;
const ASSET_AUTHORITATIVE_WAIT_TIMEOUT_MS = 20_000;

export interface VersionedPortfolioEntity {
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

export interface AuthoritativeState<Entity extends VersionedPortfolioEntity> {
  readonly generation: number;
  readonly serverEntities: Map<string, Entity>;
  readonly commandFloors: Map<string, Entity>;
  readonly startupEntities: Map<string, Entity>;
  readonly waiters: Set<AuthoritativeWaiter<Entity>>;
  readonly subscriptions: Map<number, AuthoritativeSubscriptionStatus>;
  failureCode?: string;
  ready: boolean;
}

export const assetAuthoritativeStates = new Map<string, AuthoritativeState<Asset>>();
export const stockAuthoritativeStates =
  new Map<string, AuthoritativeState<StockHolding>>();
export const cryptoAuthoritativeStates =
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

export function getOrCreateAuthoritativeState<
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

export function authoritativeEntity<Entity extends VersionedPortfolioEntity>(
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

export function publishAuthoritativeEntities<Entity extends VersionedPortfolioEntity>(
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

export function waitForAuthoritativeEntity<Entity extends VersionedPortfolioEntity>(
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

export function recordCommandFloor<Entity extends VersionedPortfolioEntity>(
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

export function captureStartupEntities<Entity extends VersionedPortfolioEntity>(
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

export function capturedStartupEntity<Entity extends VersionedPortfolioEntity>(
  state: AuthoritativeState<Entity> | undefined,
  entityId: string,
  aggregateVersion: number
): Entity | undefined {
  return state?.startupEntities.get(
    startupEntityKey(entityId, aggregateVersion)
  );
}

export function needsAuthoritativeBase<Entity extends VersionedPortfolioEntity>(
  state: AuthoritativeState<Entity>,
  entityId: string,
  aggregateVersion: number,
  previousMutation: Promise<void> | undefined,
  startupBase: Entity | undefined
): boolean {
  if (previousMutation || startupBase || !state.ready) return true;
  const entity = authoritativeEntity(state, entityId);
  return entity !== undefined && entity.aggregateVersion > aggregateVersion;
}

export function registerAuthoritativeSubscription<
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

export function failAuthoritativeSubscription<Entity extends VersionedPortfolioEntity>(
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

export function unregisterAuthoritativeSubscription<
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
