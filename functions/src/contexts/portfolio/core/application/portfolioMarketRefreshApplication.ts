import type {
  PortfolioCommandMetadata,
  PortfolioCommandResult,
  PortfolioMarketQuotePort,
  PortfolioMarketQuoteResult,
  PortfolioMarketTarget,
  PortfolioProviderHealthPort,
  PortfolioRuntimeEvent,
  PortfolioRuntimePosition,
  PortfolioRuntimeStorePort,
} from "./ports/out/portfolioRuntimeStorePort";
import {
  commit,
  error,
  noWrite,
  success,
  type PortfolioAtomicExecutor,
} from "./portfolioRuntimeSupport";
import {
  positionEvent,
  revalueAsset,
  valuationEvent,
} from "./portfolioRuntimeValuation";
import {
  marketTargets,
  providerObservations,
  quoteWithRetries,
  withConcurrency,
} from "./portfolioMarketRefreshPolicy";

export interface PortfolioMarketRefreshCommand {
  refreshMarketValues(input: {
    readonly metadata: PortfolioCommandMetadata;
    readonly assetClass: "stock" | "crypto" | "physical-gold" | "all";
    readonly assetId?: string;
  }): Promise<PortfolioCommandResult>;
}

export function createPortfolioMarketRefreshCommand(dependencies: {
  readonly atomic: PortfolioAtomicExecutor;
  readonly store: PortfolioRuntimeStorePort;
  readonly marketQuotes: PortfolioMarketQuotePort;
  readonly providerHealth?: PortfolioProviderHealthPort;
}): PortfolioMarketRefreshCommand {
  return {
    async refreshMarketValues({ metadata, assetClass, assetId }) {
      const scopeKey = assetId === undefined ? "household" : `asset:${assetId}`;
      const lease = await dependencies.store.acquireRefreshLease(metadata, scopeKey);
      if (lease.kind === "replayed") return lease.value;
      if (lease.kind === "rate-limited") return error("MARKET_REFRESH_RATE_LIMITED", true);
      if (lease.kind === "payload-mismatch") {
        return error("IDEMPOTENCY_PAYLOAD_MISMATCH");
      }
      if (lease.kind === "busy") {
        return success({
          refreshedCount: 0,
          targetCount: 0,
          retainedLastSuccessCount: 0,
          failedCount: 0,
          skippedReason: "MARKET_REFRESH_IN_PROGRESS",
        });
      }
      if (lease.kind === "failed") return error("PORTFOLIO_UOW_FAILED", true);

      let providerHealthRecords: Promise<unknown> | undefined;
      try {
        const scope = { assetId, automationPlans: false, positions: assetClass !== "physical-gold" };
        // 시세 대상 판정에는 소유자 이름이 필요 없고, 저장 시점에는 최신 프로필로 다시 매핑합니다.
        const snapshot = await dependencies.store.readState(metadata.householdId, { ...scope, ownerProfiles: false });
        const targets = marketTargets(snapshot, assetClass, assetId);
        const completedTargetKeys = new Set(lease.completedTargetKeys ?? []);
        const pendingTargets = targets.filter(target => !completedTargetKeys.has(target.targetKey));
        const results = new Map<string, PortfolioMarketQuoteResult>();
        const executions: {
          target: PortfolioMarketTarget;
          result: PortfolioMarketQuoteResult;
          attempts: readonly {
            readonly result: PortfolioMarketQuoteResult;
            readonly latencyMs: number;
          }[];
        }[] = [];
        const quoteKey = (target: PortfolioMarketTarget) => `${target.market}\u0000${target.instrumentCode}`;
        const uniqueTargets = new Map<string, PortfolioMarketTarget>();
        for (const target of pendingTargets) {
          if (!uniqueTargets.has(quoteKey(target))) uniqueTargets.set(quoteKey(target), target);
        }
        const quoteTargets = [...uniqueTargets.values()];
        const quoted = new Map<string, Awaited<ReturnType<typeof quoteWithRetries>>>();
        // Workers and page boundaries belong to provider quotes, not positions:
        // repeated holdings must not occupy slots or re-fetch across pages.
        for (let offset = 0; offset < quoteTargets.length; offset += 50) {
          const pageResults = await withConcurrency(quoteTargets.slice(offset, offset + 50), 5, async target => ({
            target,
            execution: await quoteWithRetries(dependencies.marketQuotes, target),
          }));
          for (const { target, execution } of pageResults) quoted.set(quoteKey(target), execution);
        }
        for (const target of pendingTargets) {
          const execution = quoted.get(quoteKey(target))!;
          results.set(target.targetKey, execution.result);
          executions.push({ target, ...execution });
        }
        if (dependencies.providerHealth !== undefined) {
          providerHealthRecords = Promise.allSettled(
            providerObservations({ metadata, scopeKey, executions }).map(
              async (observation) => dependencies.providerHealth!.recordRun(observation),
            ),
          );
        }
        const snapshotAssets = new Map(snapshot.assets.map(asset => [asset.assetId, asset]));
        const snapshotPositions = new Map(snapshot.positions.map(position => [position.positionId, position]));
        let retainedLastSuccessCount = 0;
        const failedTargets = executions.flatMap(({ target, result }) => {
          if (result.kind === "failure") {
            const retained = target.positionId === undefined
              ? (snapshotAssets.get(target.assetId)?.currentBalance ?? 0) > 0
              : snapshotPositions.get(target.positionId)?.lastQuote !== undefined;
            if (!retained) {
              return [{
                targetKey: target.targetKey, assetId: target.assetId,
                ...(target.positionId === undefined ? {} : { positionId: target.positionId }),
                code: result.code, retryable: result.retryable,
              }];
            }
            retainedLastSuccessCount += 1;
          }
          completedTargetKeys.add(target.targetKey);
          return [];
        });
        const failedCount = failedTargets.length;

        return await dependencies.atomic(metadata, (state) => {
          const beforeAssets = new Map(state.assets.map(asset => [asset.assetId, asset]));
          const positionIndex = new Map(state.positions.map((position, index) => [position.positionId, index]));
          if (targets.some(target => {
            const beforeAsset = snapshotAssets.get(target.assetId);
            const currentAsset = beforeAssets.get(target.assetId);
            if (beforeAsset?.aggregateVersion !== currentAsset?.aggregateVersion) return true;
            if (target.positionId === undefined) return false;
            const index = positionIndex.get(target.positionId);
            return index === undefined ||
              snapshotPositions.get(target.positionId)?.aggregateVersion !== state.positions[index].aggregateVersion;
          })) return noWrite(state, error("VALUATION_VERSION_MISMATCH", true));
          if (assetId !== undefined) {
            const scopedAsset = beforeAssets.get(assetId);
            if (scopedAsset === undefined) {
              return noWrite(state, error("ASSET_NOT_FOUND"));
            }
            if (scopedAsset.lifecycleState !== "active") {
              return noWrite(state, error("ASSET_NOT_ACTIVE"));
            }
          }
          const positions = [...state.positions];
          const changedAccounts = new Map<string, PortfolioRuntimePosition[]>();
          const goldBalances = new Map<string, number>();
          const events: PortfolioRuntimeEvent[] = [];
          let refreshedCount = 0;

          for (const target of marketTargets(state, assetClass, assetId)) {
            const result = results.get(target.targetKey);
            if (result?.kind !== "success") continue;
            if (target.positionId !== undefined) {
              const index = positionIndex.get(target.positionId);
              if (index === undefined) continue;
              const current = positions[index];
              if (current.assetId !== target.assetId || current.lifecycleState !== "active" ||
                  current.instrumentCode !== target.instrumentCode) continue;
              const updated: PortfolioRuntimePosition = {
                ...current,
                lastQuote: { ...result.quote },
                ...(result.quoteAsOf === undefined
                  ? {}
                  : { quoteAsOf: result.quoteAsOf }),
                aggregateVersion: current.aggregateVersion + 1,
                updatedAt: metadata.occurredAt,
              };
              positions[index] = updated;
              if (!changedAccounts.has(updated.assetId)) changedAccounts.set(updated.assetId, []);
              refreshedCount += 1;
              events.push(
                positionEvent({
                  operation: "quote-refreshed",
                  before: current,
                  after: updated,
                  occurredAt: metadata.occurredAt,
                }),
              );
              continue;
            }

            const asset = beforeAssets.get(target.assetId);
            if (
              asset === undefined ||
              asset.lifecycleState !== "active" ||
              asset.type !== "gold" ||
              asset.subType !== "physical" ||
              asset.quantity === undefined
            ) {
              continue;
            }
            goldBalances.set(asset.assetId, Math.round((asset.quantity * result.quote.priceInWon) / target.priceScale));
            refreshedCount += 1;
          }

          // 평가액에는 이번에 실패하거나 재시도에서 건너뛴 보유 종목도 포함해야 합니다.
          for (const position of positions) changedAccounts.get(position.assetId)?.push(position);
          const assets = state.assets.map((asset) => {
            const holdings = changedAccounts.get(asset.assetId);
            if (holdings) return revalueAsset(asset, holdings, metadata.occurredAt);
            const goldBalance = goldBalances.get(asset.assetId);
            if (goldBalance !== undefined) {
              return {
                ...asset,
                currentBalance: goldBalance,
                aggregateVersion: asset.aggregateVersion + 1,
                updatedAt: metadata.occurredAt,
              };
            }
            return asset;
          });
          for (const asset of assets) {
            const before = beforeAssets.get(asset.assetId);
            if (
              before !== undefined &&
              before.aggregateVersion !== asset.aggregateVersion
            ) {
              events.push(
                valuationEvent({
                  before,
                  after: asset,
                  reason: "market-refresh",
                  occurredAt: metadata.occurredAt,
                }),
              );
            }
          }
          return commit(
            { ...state, assets, positions },
            events,
            success({
              refreshedCount,
              targetCount: targets.length,
              retainedLastSuccessCount,
              failedCount,
              ...(failedCount > 0 ? { completedTargetKeys: [...completedTargetKeys], failedTargets, retryCommandId: metadata.commandId } : {}),
            }),
          );
        }, scope);
      } catch {
        return error("MARKET_REFRESH_FAILED", true);
      } finally {
        // Independent observation writes must finish even when valuation fails.
        await providerHealthRecords;
        await dependencies.store.releaseRefreshLease(metadata, scopeKey);
      }
    },
  };
}
