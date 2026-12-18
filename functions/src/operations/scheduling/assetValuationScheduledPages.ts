import { createHash } from "node:crypto";

import type * as firestore from "firebase-admin/firestore";

import {
  FirebaseActivePortfolioHouseholdReader,
  FirebaseAssetSnapshotProjectionSource,
  FirebaseAssetSnapshotProjectionStore,
  type ActivePortfolioHouseholdPage,
} from "../../adapters/firebase/portfolio/firebaseAssetSnapshotProjection";
import { FirebasePortfolioMarketData } from "../../adapters/firebase/portfolio/firebasePortfolioMarketData";
import { recordDeviceMarketClosing } from "../../adapters/firebase/portfolio/deviceMarketClosings";
import { isDeviceOnlyHousehold } from "../../adapters/firebase/privacy/deviceOnly";
import { FirebasePortfolioQuoteObservations } from "../../adapters/firebase/portfolio/firebasePortfolioQuoteObservations";
import { FirebasePortfolioProviderHealthStore } from "../../adapters/firebase/portfolio/firebasePortfolioProviderHealthStore";
import { FirebasePortfolioRuntimeStore } from "../../adapters/firebase/portfolio/firebasePortfolioRuntimeStore";
import {
  createAssetSnapshotProjectionApplication,
  type AssetSnapshotProjectionInputPort,
} from "../../contexts/portfolio/core/public";
import { createPortfolioRuntimeApplication } from "../../contexts/portfolio/core/application/portfolioRuntimeApplication";
import type {
  PortfolioCommandMetadata,
  PortfolioCommandResult,
  PortfolioProviderHealthPort,
} from "../../contexts/portfolio/core/application/ports/out/portfolioRuntimeStorePort";
import type {
  ScheduledFeaturePagePort,
  ScheduledTargetOutcome,
} from "../../platform/external-operations/application/ports/out/scheduledJobExecutionPorts";

const REFRESH_PHASE = "asset-valuation:refresh";
const SNAPSHOT_PHASE = "asset-valuation:snapshot";
const COMPLETE = "asset-valuation:complete";

export interface AssetValuationHouseholdPageReader {
  next(afterHouseholdId?: string): Promise<ActivePortfolioHouseholdPage | undefined>;
}

export interface AssetValuationRefreshWorkflow {
  refreshMarketValues(input: {
    readonly metadata: PortfolioCommandMetadata;
    readonly assetClass: "all";
  }): Promise<PortfolioCommandResult>;
}

function hash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function checkpoint(phase: typeof REFRESH_PHASE | typeof SNAPSHOT_PHASE, cursor?: string): string {
  return cursor === undefined
    ? phase
    : `${phase}:${Buffer.from(cursor, "utf8").toString("base64url")}`;
}

function parseCheckpoint(value: string | undefined): {
  readonly phase: typeof REFRESH_PHASE | typeof SNAPSHOT_PHASE;
  readonly cursor?: string;
} {
  if (value === undefined || value === REFRESH_PHASE) {
    return { phase: REFRESH_PHASE };
  }
  if (value === SNAPSHOT_PHASE) return { phase: SNAPSHOT_PHASE };
  for (const phase of [REFRESH_PHASE, SNAPSHOT_PHASE] as const) {
    const prefix = `${phase}:`;
    if (value.startsWith(prefix)) {
      return {
        phase,
        cursor: Buffer.from(value.slice(prefix.length), "base64url").toString("utf8"),
      };
    }
  }
  throw new Error("ASSET_VALUATION_CHECKPOINT_INVALID");
}

function targetId(phase: "refresh" | "snapshot", householdId: string): string {
  return `asset-valuation:${phase}:${hash(householdId)}`;
}

function refreshMetadata(input: {
  readonly householdId: string;
  readonly executionKey: string;
  readonly scheduledFor: string;
}): PortfolioCommandMetadata {
  const commandId = `asset-valuation-${hash(
    `${input.executionKey}\u0000${input.householdId}`,
  )}`;
  return {
    householdId: input.householdId,
    principalUid: "system:asset-valuation-daily",
    actorMemberId: "system",
    commandId,
    idempotencyKey: commandId,
    commandName: "portfolio.refresh-market-values.v1",
    payloadFingerprint: hash(
      `portfolio.refresh-market-values.v1\u0000all\u0000${input.householdId}`,
    ),
    occurredAt: input.scheduledFor,
  };
}

function numericResultValue(
  result: Extract<PortfolioCommandResult, { readonly kind: "success" }>,
  field: "refreshedCount" | "retainedLastSuccessCount" | "targetCount" | "failedCount",
): number {
  const value = result.value[field];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function refreshOutcome(
  householdId: string,
  result: PortfolioCommandResult,
): ScheduledTargetOutcome {
  if (result.kind === "error") {
    return {
      targetId: targetId("refresh", householdId),
      outcome: {
        kind: "FAILED",
        code: result.code,
        retryable: result.retryable === true,
      },
    };
  }
  if (result.value.skippedReason === "HOUSEHOLD_NOT_ACTIVE") return inactiveOutcome("refresh", householdId);
  if (result.value.skippedReason === "MARKET_REFRESH_IN_PROGRESS") {
    return {
      targetId: targetId("refresh", householdId),
      outcome: {
        kind: "SKIPPED",
        receipt: "MARKET_REFRESH_IN_PROGRESS",
      },
    };
  }
  const refreshed = numericResultValue(result, "refreshedCount");
  const retained = numericResultValue(result, "retainedLastSuccessCount");
  const targets = numericResultValue(result, "targetCount");
  const failed = numericResultValue(result, "failedCount");
  if (failed > 0) return {
    targetId: targetId("refresh", householdId),
    outcome: { kind: "FAILED", code: refreshed + retained > 0 ? "PARTIAL_QUOTE_FAILURE" : "ALL_QUOTES_FAILED", retryable: true },
  };
  return {
    targetId: targetId("refresh", householdId),
    outcome:
      retained > 0
        ? {
            kind: "SKIPPED",
            receipt: `terminal-retained:${retained}:refreshed:${refreshed}:targets:${targets}`,
          }
        : {
            kind: "SUCCEEDED",
            receipt: `refreshed:${refreshed}:targets:${targets}`,
          },
  };
}

function inactiveOutcome(
  phase: "refresh" | "snapshot",
  householdId: string,
): ScheduledTargetOutcome {
  return {
    targetId: targetId(phase, householdId),
    outcome: { kind: "SKIPPED", receipt: "HOUSEHOLD_NOT_ACTIVE" },
  };
}

export function createAssetValuationScheduledPages(
  input: {
    readonly database: firestore.Firestore;
    readonly executionKey: string;
    readonly scheduledFor: string;
    readonly asOfDate: string;
  },
  overrides: {
    readonly households?: AssetValuationHouseholdPageReader;
    readonly refresh?: AssetValuationRefreshWorkflow;
    readonly snapshots?: AssetSnapshotProjectionInputPort;
    readonly deviceQuotes?: Pick<FirebasePortfolioMarketData, "getQuote">;
    readonly providerHealth?: PortfolioProviderHealthPort;
  } = {},
): ScheduledFeaturePagePort {
  const portfolioStore = new FirebasePortfolioRuntimeStore(input.database);
  const providerHealth = overrides.providerHealth ?? new FirebasePortfolioProviderHealthStore(input.database);
  const marketQuotes = new FirebasePortfolioMarketData(undefined, new FirebasePortfolioQuoteObservations(input.database));
  const households =
    overrides.households ?? new FirebaseActivePortfolioHouseholdReader(input.database);
  const refresh =
    overrides.refresh ??
    createPortfolioRuntimeApplication({
      store: portfolioStore,
      marketQuotes,
      providerHealth,
    });
  const snapshots =
    overrides.snapshots ??
    createAssetSnapshotProjectionApplication({
      source: new FirebaseAssetSnapshotProjectionSource(input.database),
      store: new FirebaseAssetSnapshotProjectionStore(input.database),
    });
  const refreshHousehold = async (householdId: string) => refreshOutcome(householdId, await refresh.refreshMarketValues({
    metadata: refreshMetadata({ ...input, householdId }),
    assetClass: "all",
  }));

  return {
    async nextPage(rawCheckpoint, skipTarget, targetResult) {
      if (rawCheckpoint === COMPLETE) return undefined;
      const current = parseCheckpoint(rawCheckpoint);
      const household = await households.next(current.cursor);

      if (household === undefined) {
        if (current.phase === REFRESH_PHASE) {
          return {
            ...(rawCheckpoint === undefined
              ? {}
              : { checkpointBefore: rawCheckpoint }),
            checkpointAfter: SNAPSHOT_PHASE,
            targets: [
              {
                targetId: "asset-valuation:refresh-phase-complete",
                outcome: { kind: "SUCCEEDED", receipt: "TERMINAL" },
              },
            ],
          };
        }
        return {
          ...(rawCheckpoint === undefined
            ? {}
            : { checkpointBefore: rawCheckpoint }),
          checkpointAfter: COMPLETE,
          terminal: true,
          targets: [
            {
              targetId: "asset-valuation:snapshot-phase-complete",
              outcome: { kind: "SUCCEEDED", receipt: "TERMINAL" },
            },
          ],
        };
      }

      const checkpointAfter = checkpoint(current.phase, household.householdId);
      const phase = current.phase === REFRESH_PHASE ? "refresh" : "snapshot";
      if (skipTarget?.(targetId(phase, household.householdId))) return {
        ...(rawCheckpoint === undefined ? {} : { checkpointBefore: rawCheckpoint }),
        checkpointAfter,
        targets: [],
      };
      if (!household.active) {
        return {
          ...(rawCheckpoint === undefined
            ? {}
            : { checkpointBefore: rawCheckpoint }),
          checkpointAfter,
          targets: [
            inactiveOutcome(
              current.phase === REFRESH_PHASE ? "refresh" : "snapshot",
              household.householdId,
            ),
          ],
        };
      }

      if (current.phase === REFRESH_PHASE) {
        if (isDeviceOnlyHousehold(household.householdId)) {
          const target = targetId("refresh", household.householdId);
          const outcome: ScheduledTargetOutcome = await recordDeviceMarketClosing(input.database, household.householdId,
            input.asOfDate, input.scheduledFor, overrides.deviceQuotes ?? marketQuotes, {
              store: providerHealth,
              metadata: refreshMetadata({ ...input, householdId: household.householdId }),
            })
            .then(result => result === "inactive" ? inactiveOutcome("refresh", household.householdId)
              : { targetId: target, outcome: { kind: "SUCCEEDED" as const, receipt: "PUBLIC_QUOTES_RECORDED" } },
            (error: unknown) => {
              const code = error instanceof Error && /^DEVICE_MARKET_[A-Z_]+$/.test(error.message)
                ? error.message : "DEVICE_MARKET_CLOSE_FAILED";
              return { targetId: target, outcome: { kind: "FAILED" as const, code,
                retryable: code === "DEVICE_MARKET_CLOSE_FAILED" || code === "DEVICE_MARKET_PRICE_MISSING" } };
            });
          return { checkpointBefore: rawCheckpoint, checkpointAfter, targets: [outcome] };
        }
        const outcome = await refreshHousehold(household.householdId);
        return {
          ...(rawCheckpoint === undefined
            ? {}
            : { checkpointBefore: rawCheckpoint }),
          checkpointAfter,
          targets: [outcome],
        };
      }

      const prior = targetResult?.(targetId("refresh", household.householdId));
      // 이미 진행 중인 다른 갱신은 완료 영수증이 아닙니다. 예약 명령이 성공해야 당일 잔액을 확정합니다.
      const refreshResult = prior?.kind === "SKIPPED" && prior.receipt === "MARKET_REFRESH_IN_PROGRESS"
        ? (await refreshHousehold(household.householdId)).outcome : prior;
      if (refreshResult?.kind === "SKIPPED" && refreshResult.receipt === "HOUSEHOLD_NOT_ACTIVE") return {
        checkpointBefore: rawCheckpoint, checkpointAfter, targets: [inactiveOutcome("snapshot", household.householdId)],
      };
      if (refreshResult === undefined || refreshResult.kind === "FAILED" ||
          (refreshResult.kind === "SKIPPED" && refreshResult.receipt === "MARKET_REFRESH_IN_PROGRESS")) return {
        ...(rawCheckpoint === undefined ? {} : { checkpointBefore: rawCheckpoint }), checkpointAfter,
        targets: [{ targetId: targetId("snapshot", household.householdId), outcome: {
          kind: "FAILED", code: "VALUATION_REFRESH_INCOMPLETE",
          retryable: refreshResult?.kind !== "FAILED" || refreshResult.retryable !== false,
        } }],
      };
      if (isDeviceOnlyHousehold(household.householdId)) return {
        checkpointBefore: rawCheckpoint, checkpointAfter,
        targets: [{ targetId: targetId("snapshot", household.householdId), outcome: {
          kind: "SKIPPED", receipt: "DEVICE_VISIT_REQUIRED",
        } }],
      };
      const result = await snapshots.project({
        householdId: household.householdId,
        localDate: input.asOfDate,
        sourceCheckpoint: `${input.executionKey}:${hash(household.householdId)}`,
        calculatedAt: input.scheduledFor,
      });
      let outcome: ScheduledTargetOutcome;
      if (result.kind === "projected" || result.kind === "replayed") {
        outcome = {
          targetId: targetId("snapshot", household.householdId),
          outcome:
            result.kind === "replayed"
              ? { kind: "SKIPPED", receipt: "SNAPSHOT_REPLAYED" }
              : { kind: "SUCCEEDED", receipt: "SNAPSHOT_PROJECTED" },
        };
      } else if (result.kind === "validation-error") {
        outcome = {
          targetId: targetId("snapshot", household.householdId),
          outcome: { kind: "FAILED", code: result.code, retryable: false },
        };
      } else {
        outcome = {
          targetId: targetId("snapshot", household.householdId),
          outcome: { kind: "FAILED", code: result.code, retryable: true },
        };
      }
      return {
        ...(rawCheckpoint === undefined
          ? {}
          : { checkpointBefore: rawCheckpoint }),
        checkpointAfter,
        targets: [outcome],
      };
    },
  };
}
