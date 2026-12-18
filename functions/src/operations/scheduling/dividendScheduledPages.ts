import type * as firestore from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";

import { FirebaseDividendEventRuntimeRepository } from "../../adapters/firebase/dividends/firebaseDividendEventRuntimeRepository";
import { recordDeviceDisclosures } from "../../adapters/firebase/dividends/deviceDisclosures";
import type { KindDividendDisclosurePort } from "../../contexts/portfolio/dividends/application/ports/out/dividendScheduledRuntimePorts";
import { FirebaseDividendProviderObservation } from "../../adapters/firebase/dividends/firebaseDividendProviderObservation";
import {
  FirebaseInstrumentCatalogStorage,
  RemoteInstrumentCatalogRunSource,
} from "../../adapters/firebase/portfolio/firebaseInstrumentCatalog";
import { FirebaseDividendHoldingQuery } from "../../adapters/firebase/portfolio/firebaseDividendHoldingQuery";
import { KindEtfDividendDisclosureSource } from "../../adapters/http/kindEtfDividendDisclosureSource";
import { NodeExternalTextHttpTransport } from "../../adapters/http/nodeExternalTextHttpTransport";
import { createInstrumentCatalogApplication } from "../../contexts/portfolio/holdings/application/instrumentCatalogApplication";
import { createDividendScheduledRuntimeApplication } from "../../contexts/portfolio/dividends/application/dividendScheduledRuntimeApplication";
import { createSafeExternalTextHttpApplication } from "../../platform/external-operations/application/safeExternalTextHttpApplication";
import type {
  ScheduledFeaturePagePort,
  ScheduledTargetOutcome,
} from "../../platform/external-operations/application/ports/out/scheduledJobExecutionPorts";

const DISCOVERY = "dividend:discovery";
const SWEEP = "dividend:sweep";
const COMPLETE = "dividend:complete";

function checkpoint(phase: typeof DISCOVERY | typeof SWEEP, cursor?: string): string {
  return cursor === undefined
    ? phase
    : `${phase}:${Buffer.from(cursor, "utf8").toString("base64url")}`;
}

function parseCheckpoint(value: string | undefined): {
  readonly phase: typeof DISCOVERY | typeof SWEEP;
  readonly cursor?: string;
} {
  if (value === undefined || value === DISCOVERY) return { phase: DISCOVERY };
  if (value === SWEEP) return { phase: SWEEP };
  for (const phase of [DISCOVERY, SWEEP] as const) {
    const prefix = `${phase}:`;
    if (value.startsWith(prefix)) {
      return {
        phase,
        cursor: Buffer.from(value.slice(prefix.length), "base64url").toString("utf8"),
      };
    }
  }
  throw new Error("DIVIDEND_CHECKPOINT_INVALID");
}

function outcome(input: {
  readonly targetId: string;
  readonly kind: "succeeded" | "skipped" | "failed";
  readonly receipt?: string;
  readonly code?: string;
  readonly retryable?: boolean;
}): ScheduledTargetOutcome {
  if (input.kind === "succeeded") {
    return {
      targetId: input.targetId,
      outcome: { kind: "SUCCEEDED", receipt: input.receipt ?? "COMMITTED" },
    };
  }
  if (input.kind === "skipped") {
    return {
      targetId: input.targetId,
      outcome: { kind: "SKIPPED", receipt: input.receipt ?? "NO_CHANGE" },
    };
  }
  return {
    targetId: input.targetId,
    outcome: {
      kind: "FAILED",
      code: input.code ?? "DIVIDEND_TARGET_FAILED",
      retryable: input.retryable ?? true,
    },
  };
}

export function createDividendScheduledPages(input: {
  readonly database: firestore.Firestore;
  readonly executionKey: string;
  readonly asOfDate: string;
  readonly periodFrom: string;
  readonly periodTo: string;
  readonly observedAt: string;
  readonly pageSize: number;
  readonly resolveKrxEtfCodes?: () => Promise<ReadonlySet<string>>;
  readonly resolveKrxEtfNames?: () => Promise<ReadonlyMap<string, string>>;
  readonly disclosures?: KindDividendDisclosurePort;
}): ScheduledFeaturePagePort {
  const events = new FirebaseDividendEventRuntimeRepository(input.database);
  const resolveNames =
    input.resolveKrxEtfNames ??
    (() => {
      let cached: Promise<ReadonlyMap<string, string>> | undefined;
      return () => {
        cached ??= (async () => {
          const bucket = getStorage().bucket();
          const storage = new FirebaseInstrumentCatalogStorage(
            input.database,
            bucket,
          );
          const catalog = createInstrumentCatalogApplication({
            runSource: new RemoteInstrumentCatalogRunSource(bucket),
            publicationStore: storage,
            readStore: storage,
            minimumSourceCounts: { domestic: 3_500, us: 9_000 },
          });
          const result = await catalog.read({ now: input.observedAt });
          if (result.kind !== "success") {
            throw new Error("DIVIDEND_ETF_CATALOG_UNAVAILABLE");
          }
          return new Map(
            result.snapshot.items
              .filter(
                ({ market, instrumentType }) =>
                  market === "KRX" && instrumentType === "ETF",
              )
              .map(({ code, name }) => [code.toLocaleUpperCase("en-US"), name]),
          );
        })();
        return cached;
      };
    })();
  const resolveKrxEtfCodes = input.resolveKrxEtfCodes ?? (async () => new Set((await resolveNames()).keys()));
  const disclosures = input.disclosures ?? new KindEtfDividendDisclosureSource(
      createSafeExternalTextHttpApplication({
        policy: {
          providers: [
            {
              provider: "KIND",
              allowedHosts: ["kind.krx.co.kr"],
              allowedPorts: [443],
              maxRedirectHops: 3,
            },
          ],
          timeoutMs: 10_000,
          maxAttempts: 3,
          maxResponseBytes: 8 * 1024 * 1024,
        },
        transport: new NodeExternalTextHttpTransport(),
      }),
    );
  const application = createDividendScheduledRuntimeApplication({
    holdings: new FirebaseDividendHoldingQuery(input.database, resolveKrxEtfCodes),
    disclosures,
    events,
    providerObservations: new FirebaseDividendProviderObservation(input.database),
  });

  return {
    async nextPage(rawCheckpoint, skipTarget, targetResult) {
      if (rawCheckpoint === COMPLETE) return undefined;
      const current = parseCheckpoint(rawCheckpoint);
      if (current.phase === DISCOVERY) {
        const selected = process.env.DEVICE_ONLY_HOUSEHOLD_ID;
        const targetId = "dividend:public-disclosures";
        const device: ScheduledTargetOutcome[] = [];
        if (!current.cursor && selected && !skipTarget?.(targetId)) {
          try {
            const outcome = await recordDeviceDisclosures(input.database, selected, disclosures, resolveNames,
              input.observedAt, input.periodFrom, input.periodTo,
              (target, result) => application.recordProviderResult(target, result, {
                executionKey: input.executionKey, observedAt: input.observedAt,
              }));
            device.push({ targetId, outcome: outcome === "inactive"
              ? { kind: "SKIPPED", receipt: "HOUSEHOLD_NOT_ACTIVE" }
              : { kind: "SUCCEEDED", receipt: "PUBLIC_DISCLOSURES_CHECKED" } });
          } catch {
            device.push({ targetId, outcome: { kind: "FAILED", code: "DEVICE_DISCLOSURE_UNAVAILABLE", retryable: true } });
          }
        }
        const result = await application.runDiscoveryPage({
          skipTarget,
          ...(current.cursor === undefined ? {} : { cursor: current.cursor }),
          limit: input.pageSize,
          concurrency: 2,
          periodFrom: input.periodFrom,
          periodTo: input.periodTo,
          executionKey: input.executionKey,
          observedAt: input.observedAt,
        });
        return {
          ...(rawCheckpoint === undefined ? {} : { checkpointBefore: rawCheckpoint }),
          checkpointAfter:
            result.nextCursor === undefined
              ? SWEEP
              : checkpoint(DISCOVERY, result.nextCursor),
          targets: [...device, ...result.items.map(outcome)],
        };
      }

      const result = await application.runLifecyclePage({
        skipTarget,
        ...(current.cursor === undefined ? {} : { cursor: current.cursor }),
        limit: input.pageSize,
        executionKey: input.executionKey,
        asOfDate: input.asOfDate,
        observedAt: input.observedAt,
      });
      if (result.nextCursor !== undefined) {
        return {
          checkpointBefore: rawCheckpoint,
          checkpointAfter: checkpoint(SWEEP, result.nextCursor),
          targets: result.items.map(outcome),
        };
      }
      // 실패한 종목만 재수집한 경우에도 새로 지급·정정된 이벤트를 합계에 포함합니다.
      // 이전 성공과 별도 작업으로 기록해야 재집계 실패도 재시도 대상에 남습니다.
      const base = "dividend:annual-projections";
      let projectionTarget = base;
      for (let attempt = 1; targetResult?.(projectionTarget)?.kind === "SUCCEEDED"; attempt++) {
        projectionTarget = base + ":" + attempt;
      }
      try {
        const projection = await events.rebuildAllAnnualProjections({
          sourceCheckpoint: input.executionKey,
          observedAt: input.observedAt,
        });
        return {
          checkpointBefore: rawCheckpoint,
          checkpointAfter: COMPLETE,
          terminal: true,
          targets: [
            ...result.items.map(outcome),
            {
              targetId: projectionTarget,
              outcome: {
                kind: "SUCCEEDED" as const,
                receipt: `replaced:${projection.projectionCount}`,
              },
            },
          ],
        };
      } catch {
        return {
          checkpointBefore: rawCheckpoint,
          checkpointAfter: COMPLETE,
          terminal: true,
          targets: [
            ...result.items.map(outcome),
            {
              targetId: projectionTarget,
              outcome: {
                kind: "FAILED" as const,
                code: "DIVIDEND_PROJECTION_REBUILD_FAILED",
                retryable: true,
              },
            },
          ],
        };
      }
    },
  };
}
