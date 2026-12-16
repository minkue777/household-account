export interface VersionedEntity {
  readonly id: string;
  readonly aggregateVersion: number;
}

interface ProjectionSubscription<Entity extends VersionedEntity> {
  base: readonly Entity[];
  source: ProjectionSource | undefined;
  serverRevision: number;
  readonly accept: (entity: Entity) => boolean;
  readonly callback: (entities: Entity[]) => void;
}

interface PendingMutation<Entity extends VersionedEntity> {
  readonly entityId: string;
  readonly kind: 'create' | 'update' | 'delete';
  readonly patch?: Partial<Entity>;
  readonly observedBy: ReadonlySet<number>;
  readonly serverRevisionAtBegin: ReadonlyMap<number, number>;
  readonly original?: Entity;
  canonical?: Entity;
  committed: boolean;
  readonly expectedVersion?: number;
}

export type ProjectionSource = 'server' | 'cache';

export interface OptimisticProjectionSubscription<Entity> {
  publish(entities: readonly Entity[], source: ProjectionSource): void;
  dispose(): void;
}

function operationId(prefix: string): string {
  return `${prefix}-${globalThis.crypto?.randomUUID?.()
    ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`}`;
}

/** 서버 권위형 command와 실시간 read model 사이의 지연만 가리는 공통 projection store입니다. */
export class OptimisticEntityProjection<Entity extends VersionedEntity> {
  // reset 후에도 이전 구독의 늦은 publish와 dispose가 새 구독에 닿지 않도록 번호를 유지합니다.
  private nextSubscriptionId = 1;
  private readonly subscriptions = new Map<number, ProjectionSubscription<Entity>>();
  private readonly pending = new Map<string, PendingMutation<Entity>>();
  private readonly retainedSnapshots = new Map<string, readonly Entity[]>();

  constructor(
    private readonly prefix: string,
    private readonly compare: (left: Entity, right: Entity) => number
  ) {}

  subscribe(
    callback: (entities: Entity[]) => void,
    accept: (entity: Entity) => boolean = () => true,
    retentionKey?: string
  ): OptimisticProjectionSubscription<Entity> {
    const subscriptionId = this.nextSubscriptionId++;
    const retained = retentionKey === undefined
      ? undefined
      : this.retainedSnapshots.get(retentionKey);
    const subscription: ProjectionSubscription<Entity> = {
      base: retained ?? [],
      source: retentionKey !== undefined && retained === undefined ? undefined : 'cache',
      serverRevision: 0,
      accept,
      callback,
    };
    this.subscriptions.set(subscriptionId, subscription);
    if (retained !== undefined) {
      if (this.pending.size === 0) this.emit(subscription);
      else this.emitAll();
    }
    return {
      publish: (entities, source) => {
        const subscription = this.subscriptions.get(subscriptionId);
        if (!subscription) return;
        subscription.base = [...entities];
        if (retentionKey !== undefined) {
          this.retainedSnapshots.set(retentionKey, subscription.base);
        }
        subscription.source = source;
        if (source === 'server') subscription.serverRevision += 1;
        // A source read alone does not change other subscriptions. In the common
        // read-only path, avoid rendering every underlying screen behind a modal.
        if (this.pending.size === 0) this.emit(subscription);
        else {
          this.reconcile();
          this.emitAll();
        }
      },
      dispose: () => {
        if (!this.subscriptions.delete(subscriptionId)) return;
        if (this.pending.size > 0) {
          this.reconcile();
          this.emitAll();
        }
      },
    };
  }

  current(entityId: string): Entity | undefined {
    let latest = this.sourceCurrent(entityId);
    if (this.pending.size === 0) return latest;
    this.pending.forEach(mutation => {
      if (mutation.entityId !== entityId) return;
      for (const row of [mutation.original, mutation.canonical]) {
        if (row && (!latest || row.aggregateVersion > latest.aggregateVersion)) latest = row;
      }
    });
    return latest && this.applyMutations([latest], entityId)[0];
  }

  sourceCurrent(entityId: string): Entity | undefined {
    let latest: Entity | undefined;
    this.subscriptions.forEach(({ base }) => {
      for (const row of base) {
        if (row.id === entityId && (!latest || row.aggregateVersion > latest.aggregateVersion)) latest = row;
      }
    });
    return latest;
  }

  beginUpdate(entityId: string, patch: Partial<Entity>, expectedVersion?: number): string {
    return this.begin({ entityId, kind: 'update', patch, expectedVersion });
  }

  /**
   * Projects another update while an earlier update for the same entity is
   * still in flight. The caller must serialize the corresponding commands.
   */
  beginQueuedUpdate(entityId: string, patch: Partial<Entity>): string {
    return this.begin({
      entityId,
      kind: 'update',
      patch,
      allowPendingUpdate: true,
    });
  }

  beginCreate(entity: Entity): string {
    if (this.current(entity.id) !== undefined) {
      throw new Error(`${this.prefix.toUpperCase()}_ENTITY_ALREADY_EXISTS`);
    }
    return this.begin({ entityId: entity.id, kind: 'create', canonical: entity });
  }

  beginDelete(entityId: string): string {
    return this.begin({ entityId, kind: 'delete' });
  }

  /**
   * Projects a delete behind one or more in-flight updates for the same entity.
   * The caller must serialize the corresponding commands.
   */
  beginQueuedDelete(entityId: string): string {
    return this.begin({
      entityId,
      kind: 'delete',
      allowPendingUpdate: true,
    });
  }

  commitUpdate(id: string, canonical: Entity): void {
    const mutation = this.pending.get(id);
    if (!mutation) return;
    mutation.committed = true;
    mutation.canonical = canonical;
    this.reconcile();
    this.emitAll();
  }

  commitCreate(id: string, canonical: Entity): void {
    this.commitUpdate(id, canonical);
  }

  commitDelete(id: string): void {
    const mutation = this.pending.get(id);
    if (!mutation) return;
    mutation.committed = true;
    this.reconcile();
    this.emitAll();
  }

  rollback(id: string): void {
    if (!this.pending.delete(id)) return;
    this.emitAll();
  }

  reset(): void {
    this.pending.clear();
    this.subscriptions.clear();
    this.retainedSnapshots.clear();
  }

  private begin(input: {
    entityId: string;
    kind: PendingMutation<Entity>['kind'];
    patch?: Partial<Entity>;
    canonical?: Entity;
    allowPendingUpdate?: boolean;
    expectedVersion?: number;
  }): string {
    const existingMutations = Array.from(this.pending.values())
      .filter(({ entityId }) => entityId === input.entityId);
    const hasPendingMutation = existingMutations.some(({ committed }) => !committed);
    const mayQueueAfterPendingUpdate =
      input.allowPendingUpdate === true
      && (input.kind === 'update' || input.kind === 'delete')
      && existingMutations
        .filter(({ committed }) => !committed)
        .every(({ kind }) => kind === 'update');
    if (
      (hasPendingMutation && !mayQueueAfterPendingUpdate)
      || existingMutations.at(-1)?.kind === 'delete'
    ) {
      throw new Error(`${this.prefix.toUpperCase()}_MUTATION_ALREADY_PENDING`);
    }
    const original = this.current(input.entityId);
    const baseVersion = input.expectedVersion ?? original?.aggregateVersion;
    const patch = input.kind === 'update' && baseVersion !== undefined && input.patch
      ? { ...input.patch, aggregateVersion: baseVersion + 1 }
      : input.patch;
    const id = operationId(`${this.prefix}-optimistic`);
    const observedBy = new Set<number>();
    const serverRevisionAtBegin = new Map<number, number>();
    this.subscriptions.forEach((subscription, subscriptionId) => {
      serverRevisionAtBegin.set(subscriptionId, subscription.serverRevision);
      if (
        subscription.base.some(
          (entity) => entity.id === input.entityId && subscription.accept(entity)
        )
      ) {
        observedBy.add(subscriptionId);
      }
    });
    this.pending.set(id, {
      entityId: input.entityId,
      kind: input.kind,
      ...(patch ? { patch } : {}),
      ...(input.canonical ? { canonical: input.canonical } : {}),
      ...(original ? { original } : {}),
      observedBy,
      serverRevisionAtBegin,
      committed: false,
      ...(input.expectedVersion === undefined ? {} : { expectedVersion: input.expectedVersion }),
    });
    this.emitAll();
    return id;
  }

  private reconcile(): void {
    this.pending.forEach((mutation, id) => {
      // A native UPDATE cannot undo a later authoritative deletion/move. This
      // only applies to its explicit expected-version hint, not Web date moves.
      if (mutation.expectedVersion !== undefined && mutation.original) {
        const removed = Array.from(this.subscriptions.entries()).some(([subscriptionId, subscription]) =>
          mutation.observedBy.has(subscriptionId) && subscription.source === 'server'
          && subscription.serverRevision > (mutation.serverRevisionAtBegin.get(subscriptionId) ?? 0)
          && subscription.accept(mutation.canonical ?? mutation.original!)
          && !subscription.base.some((entity) => entity.id === mutation.entityId));
        if (removed) { this.pending.delete(id); return; }
      }
      if (!mutation.committed) return;
      if ((mutation.kind === 'create' || mutation.kind === 'update') && mutation.canonical) {
        const relevantSubscriptions = Array.from(this.subscriptions.entries())
          .filter(([subscriptionId, { accept }]) => {
            if (mutation.kind === 'create') return accept(mutation.canonical!);
            return mutation.observedBy.has(subscriptionId)
              || (mutation.original !== undefined && accept(mutation.original))
              || accept(mutation.canonical!);
          });
        // 화면 이동으로 기존 구독이 잠시 사라졌다고 해서 서버 반영이 확인된 것은
        // 아닙니다. overlay를 유지해야 재진입 시 오래된 cache snapshot이 확정값을
        // 잠깐 되돌리지 않습니다. 새 구독의 fresh snapshot이 실제 확정을 담당합니다.
        if (relevantSubscriptions.length === 0) return;
        const confirmed = relevantSubscriptions.every(([
          subscriptionId,
          { base, source, accept, serverRevision },
        ]) => {
          if (source !== 'server') return false;
          const current = base.find((entity) => entity.id === mutation.entityId);
          if (accept(mutation.canonical!)) {
            return current !== undefined
              && current.aggregateVersion >= mutation.canonical!.aggregateVersion;
          }
          if (!current) {
            const serverRevisionAtBegin = mutation.serverRevisionAtBegin.get(subscriptionId);
            return serverRevisionAtBegin === undefined || serverRevision > serverRevisionAtBegin;
          }
          return current.aggregateVersion >= mutation.canonical!.aggregateVersion
            && !accept(current);
        });
        // A source query can legitimately stop containing an entity when an update moves it
        // into another query (for example, July -> August).  Absence from that source is not
        // proof that a cached destination query has observed the successful write.  Keep the
        // committed floor until at least one subscription has actually seen the canonical (or
        // a newer) entity; otherwise a route unsubscribe/resubscribe can resurrect stale data.
        const canonicalOrNewerObserved = Array.from(this.subscriptions.values()).some(
          ({ base, source }) => source === 'server' && base.some(
            (entity) => entity.id === mutation.entityId
              && entity.aggregateVersion >= mutation.canonical!.aggregateVersion
          )
        );
        if (confirmed && canonicalOrNewerObserved) this.pending.delete(id);
        return;
      }
      if (mutation.kind === 'delete') {
        const observedSubscriptions = Array.from(this.subscriptions.entries()).filter(
          ([subscriptionId, subscription]) => {
            return mutation.observedBy.has(subscriptionId)
              || (mutation.original !== undefined && subscription.accept(mutation.original));
          }
        );
        if (observedSubscriptions.length === 0) return;
        const confirmed = observedSubscriptions.every(([subscriptionId, subscription]) => {
          const serverRevisionAtBegin = mutation.serverRevisionAtBegin.get(subscriptionId);
          // 새 구독도 첫 서버 응답이면 충분하다. 캐시 발행 횟수로 확정을 추정하지 않는다.
          const hasFreshSnapshot = serverRevisionAtBegin === undefined
            || subscription.serverRevision > serverRevisionAtBegin;
          return subscription.source === 'server'
            && hasFreshSnapshot
            && !subscription.base.some((entity) => entity.id === mutation.entityId);
        });
        if (confirmed) {
          this.pending.forEach((candidate, candidateId) => {
            if (candidate.entityId === mutation.entityId) this.pending.delete(candidateId);
          });
        }
      }
    });
  }

  private applyMutations(base: readonly Entity[], onlyId?: string): readonly Entity[] {
    if (this.pending.size === 0) return base;
    let projected = [...base];
    this.pending.forEach((mutation) => {
      if (onlyId !== undefined && mutation.entityId !== onlyId) return;
      if (mutation.kind === 'create') {
        if (mutation.canonical) {
          const index = projected.findIndex(entity => entity.id === mutation.entityId);
          if (index < 0) projected.push(mutation.canonical);
          else if (projected[index].aggregateVersion < mutation.canonical.aggregateVersion) {
            projected[index] = mutation.canonical;
          }
        }
        return;
      }
      if (mutation.kind === 'delete') {
        projected = projected.filter((entity) => entity.id !== mutation.entityId);
        return;
      }

      const currentIndex = projected.findIndex((entity) => entity.id === mutation.entityId);
      const current = currentIndex >= 0 ? projected[currentIndex] : undefined;
      if (mutation.expectedVersion !== undefined && !current) return;
      const source = (current === undefined
        ? mutation.original
        : mutation.original === undefined
          ? current
          : current.aggregateVersion >= mutation.original.aggregateVersion
            ? current
            : mutation.original) ?? mutation.canonical;
      if (!source) return;

      // An external native command can reach Web after a newer server snapshot.
      // Its pending patch is only a hint for the exact version it edited.
      if (!mutation.canonical && mutation.expectedVersion !== undefined
        && source.aggregateVersion !== mutation.expectedVersion) return;

      const next = mutation.canonical === undefined
        ? {
            ...source,
            ...mutation.patch,
            // A server snapshot can advance while a locally projected command is still
            // waiting. Never let the older predicted version in the patch move the read
            // model backwards; queued commands derive their floor after the predecessor.
            aggregateVersion: Math.max(
              source.aggregateVersion,
              typeof mutation.patch?.aggregateVersion === 'number'
                ? mutation.patch.aggregateVersion
                : source.aggregateVersion
            ),
          }
        : current !== undefined
          && current.aggregateVersion > mutation.canonical.aggregateVersion
            ? current
            : mutation.canonical;
      if (currentIndex >= 0) {
        projected[currentIndex] = next;
      } else {
        projected.push(next);
      }
    });
    return projected;
  }

  private emitAll(): void {
    this.subscriptions.forEach((subscription) => this.emit(subscription));
  }

  private emit(subscription: ProjectionSubscription<Entity>): void {
    // 월·연간 목록이 아직 없으면 진행 중인 거래 몇 건을 전체 합계로 노출하지 않습니다.
    if (subscription.source === undefined) return;
    subscription.callback(
      this.applyMutations(subscription.base)
        .filter(subscription.accept)
        .sort(this.compare)
    );
  }
}
