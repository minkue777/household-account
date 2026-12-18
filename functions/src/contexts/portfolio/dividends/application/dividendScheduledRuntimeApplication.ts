import { positionHistoryFailure, selectNearestPositionSnapshots } from "../domain/policies/dividendEligibilityPolicy";
import type {
  DividendLifecycleEvidence,
  DividendHoldingTargetView,
  KindDividendDisclosure,
  DividendAnnouncementUpsertResult,
  DividendScheduledRuntimeDependencies,
  KindDividendDiscoveryResult,
  ScheduledDividendEvent,
} from "./ports/out/dividendScheduledRuntimePorts";

export interface DividendScheduledTargetOutcome {
  readonly targetId: string;
  readonly kind: "succeeded" | "skipped" | "failed";
  readonly receipt?: string;
  readonly code?: string;
  readonly retryable?: boolean;
}

export interface DividendScheduledPageResult {
  readonly items: readonly DividendScheduledTargetOutcome[];
  readonly nextCursor?: string;
}

function providerResultKind(
  result: KindDividendDiscoveryResult,
): "SUCCESS" | "NO_DATA" | "RETRYABLE_FAILURE" | "CONTRACT_FAILURE" {
  if (result.kind === "success") return "SUCCESS";
  if (result.kind === "no-data") return "NO_DATA";
  return result.kind === "retryable-failure"
    ? "RETRYABLE_FAILURE"
    : "CONTRACT_FAILURE";
}

function providerOutcome(
  targetId: string,
  result: KindDividendDiscoveryResult,
  changedEventIds: readonly string[] = [],
): DividendScheduledTargetOutcome {
  if (result.kind === "success") {
    return {
      targetId,
      kind: "succeeded",
      receipt: changedEventIds.length === 0 ? "NO_CHANGE" : changedEventIds.join(","),
    };
  }
  if (result.kind === "no-data") {
    return { targetId, kind: "skipped", receipt: result.code };
  }
  return {
    targetId,
    kind: "failed",
    code: result.code,
    retryable: result.kind === "retryable-failure",
  };
}

async function boundedMap<T, R>(
  values: readonly T[],
  concurrency: number,
  worker: (value: T) => Promise<R>,
): Promise<readonly R[]> {
  const results = new Array<R>(values.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, values.length) }, async () => {
      while (cursor < values.length) {
        const index = cursor;
        cursor += 1;
        results[index] = await worker(values[index]!);
      }
    }),
  );
  return results;
}

function lifecycleOutcome(
  event: ScheduledDividendEvent,
  status: "fixed" | "paid",
  aggregateVersion: number,
): DividendScheduledTargetOutcome {
  return {
    targetId: `event:${event.eventId}`,
    kind: "succeeded",
    receipt: `${status}:v${aggregateVersion}`,
  };
}

function incompleteFixedEvidence(event: ScheduledDividendEvent, sourceAssetIds = event.sourceAssetIds): boolean {
  return event.status === "fixed" && event.eligibilityAssetIds !== undefined &&
    sourceAssetIds.some(assetId => !event.eligibilityAssetIds!.includes(assetId));
}

export function recordDateClosed(recordDate: string, observedAt: string) {
  return Date.parse(observedAt) >= Date.parse(recordDate + "T19:00:00+09:00");
}

export function createDividendScheduledRuntimeApplication(
  dependencies: DividendScheduledRuntimeDependencies,
) {
  // 앞 단계에서 확인한 정정을 반영하지 못했다면 재조회가 비어 있어도 이전 수량으로 지급하지 않습니다.
  const pendingCorrections = new Map<string, string>();
  // Discovery and persisted-event rechecks share correction evidence and upsert policy.
  async function applyAnnouncement(
    target: DividendHoldingTargetView,
    disclosure: KindDividendDisclosure,
    observedAt: string,
    idempotencyKey: string,
    persisted?: ScheduledDividendEvent,
  ): Promise<DividendAnnouncementUpsertResult> {
    // 재점검은 현재 페이지의 수량 근거를 사용합니다. 저장할 때 이벤트 ID와 정정 버전을 다시 검사합니다.
    const existing = persisted ?? (disclosure.disclosureState === "active"
      ? await dependencies.events.findAnnouncement({ target, disclosure })
      : undefined);
    const sourceAssetIds = [...new Set([...(existing?.sourceAssetIds ?? []), ...target.sourceAssetIds])];
    let correction;
    if (existing?.status === "fixed" && disclosure.disclosureState === "active" &&
        (existing.recordDate !== disclosure.recordDate || existing.perShareAmount !== disclosure.perShareAmount ||
          incompleteFixedEvidence(existing, sourceAssetIds))) {
      if (!recordDateClosed(disclosure.recordDate, observedAt)) {
        return { kind: "retryable-failure", code: "RECORD_DATE_NOT_REACHED", heldEventId: existing.eventId };
      }
      try {
        const observations = await dependencies.holdings.listPositionHistory({
          householdId: target.householdId,
          sourceAssetIds,
          instrumentCode: disclosure.instrumentCode,
        });
        const selected = selectNearestPositionSnapshots({ instrumentCode: disclosure.instrumentCode, recordDate: disclosure.recordDate,
          snapshots: observations.filter(item => item.householdId === target.householdId && sourceAssetIds.includes(item.assetId)) });
        const failure = positionHistoryFailure(sourceAssetIds, selected);
        if (failure !== undefined) return { kind: "retryable-failure", code: failure, heldEventId: existing.eventId };
        correction = {
          expectedVersion: existing.aggregateVersion,
          eligibleQuantity: selected.reduce((sum, item) => sum + item.quantity, 0),
          evidence: selected.map((item): DividendLifecycleEvidence => ({ ...item, selectionKind: item.snapshotDate === disclosure.recordDate ? "exact" : "nearest" })),
        };
      } catch {
        return { kind: "retryable-failure", code: "POSITION_HISTORY_READ_FAILED", heldEventId: existing.eventId };
      }
    }
    return dependencies.events.upsertAnnouncement({
      target,
      disclosure,
      observedAt: observedAt,
      idempotencyKey: idempotencyKey,
      ...(persisted === undefined ? {} : { expectedEventId: persisted.eventId }),
      ...(correction === undefined ? {} : { correction }),
    });
  }

  async function recordProviderResult(targetId: string, result: KindDividendDiscoveryResult,
    input: { executionKey: string; observedAt: string }): Promise<boolean> {
    // Legacy identities rejected locally are not observations of provider health.
    if (result.attempts === 0) return false;
    const failed = result.kind === "retryable-failure" || result.kind === "contract-failure";
    await dependencies.providerObservations.record({
      ...input, targetId, resultKind: providerResultKind(result), attempts: result.attempts,
      ...(result.kind === "success" ? {} : { errorCode: result.code }),
      ...(!failed || result.httpStatus === undefined ? {} : { httpStatus: result.httpStatus }),
      ...(!failed || result.stage === undefined ? {} : { stage: result.stage }),
    });
    return true;
  }

  return {
    applyAnnouncement,
    recordProviderResult,
    async runDiscoveryPage(input: {
      readonly skipTarget?: (targetId: string) => boolean;
      readonly cursor?: string;
      readonly limit: number;
      readonly concurrency: number;
      readonly periodFrom: string;
      readonly periodTo: string;
      readonly executionKey: string;
      readonly observedAt: string;
    }): Promise<DividendScheduledPageResult> {
      const page = await dependencies.holdings.listActiveKrxEtfTargets({
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        limit: input.limit,
      });
      const byInstrument = new Map<
        string,
        Promise<KindDividendDiscoveryResult>
      >();
      const items = await boundedMap(
        page.items.filter(target => input.skipTarget?.(target.targetId) !== true),
        input.concurrency,
        async (target): Promise<DividendScheduledTargetOutcome> => {
          let discovery = byInstrument.get(target.instrument.code);
          if (discovery === undefined) {
            discovery = (async () => {
              const result = await dependencies.disclosures.discover({
                instrumentCode: target.instrument.code,
                instrumentName: target.instrument.name,
                periodFrom: input.periodFrom,
                periodTo: input.periodTo,
              });
              await recordProviderResult(`instrument:${target.instrument.code}`, result,
                { executionKey: input.executionKey, observedAt: input.observedAt });
              return result;
            })();
            byInstrument.set(target.instrument.code, discovery);
          }
          const result = await discovery;
          if (result.kind !== "success") return providerOutcome(target.targetId, result);

          const changedEventIds: string[] = [];
          let failure: DividendScheduledTargetOutcome | undefined;
          for (const disclosure of result.disclosures) {
            const upsert = await applyAnnouncement(target, disclosure, input.observedAt,
              `${input.executionKey}:discovery:${target.targetId}:${disclosure.sourceDisclosureId}`);
            if (upsert.kind === "retryable-failure") {
              if (upsert.heldEventId) pendingCorrections.set(upsert.heldEventId, upsert.code);
              failure = { targetId: target.targetId, kind: "failed", code: upsert.code, retryable: true };
              continue;
            }
            pendingCorrections.delete(upsert.eventId);
            if (
              upsert.kind === "created" ||
              upsert.kind === "changed" ||
              upsert.kind === "removed"
            ) {
              changedEventIds.push(upsert.eventId);
            }
          }
          return failure ?? providerOutcome(target.targetId, result, changedEventIds);
        },
      );
      return {
        items,
        ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
      };
    },

    async runLifecyclePage(input: {
      readonly skipTarget?: (targetId: string) => boolean;
      readonly cursor?: string;
      readonly limit: number;
      readonly executionKey: string;
      readonly asOfDate: string;
      readonly observedAt: string;
    }): Promise<DividendScheduledPageResult> {
      const page = await dependencies.events.listNonterminal({
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        limit: input.limit,
      });
      const items: DividendScheduledTargetOutcome[] = [];
      const recordedDisclosures = new Set<string>();
      for (const persisted of page.items) {
        let event = persisted;
        if (input.skipTarget?.(`event:${event.eventId}`) === true) continue;
        const correctionFailure = pendingCorrections.get(event.eventId);
        if (correctionFailure) {
          items.push({ targetId: `event:${event.eventId}`, kind: "failed", code: correctionFailure, retryable: true });
          continue;
        }
        const recheck = await dependencies.disclosures.recheck({
          sourceDisclosureId: event.sourceDisclosureId,
          instrumentCode: event.instrumentCode,
          instrumentName: event.instrumentName,
        });
        // Only provider receipts are shared. Rechecks and corrections stay per event.
        const observationTargetId = `disclosure:${event.sourceDisclosureId}:${event.instrumentCode}`;
        if (!recordedDisclosures.has(observationTargetId)) {
          const recorded = await recordProviderResult(observationTargetId, recheck,
            { executionKey: input.executionKey, observedAt: input.observedAt });
          if (recorded) recordedDisclosures.add(observationTargetId);
        }
        if (recheck.kind === "success") {
          const disclosure = recheck.disclosures.find(candidate =>
            candidate.sourceDisclosureId === event.sourceDisclosureId && candidate.instrumentCode === event.instrumentCode);
          if (disclosure !== undefined) {
            const target: DividendHoldingTargetView = {
              targetId: `event:${event.eventId}`, householdId: event.householdId,
              sourceAssetIds: event.sourceAssetIds,
              instrument: { market: "KRX", instrumentType: "ETF", code: event.instrumentCode,
                name: event.instrumentName, currency: "KRW" },
            };
            const upsert = await applyAnnouncement(target, disclosure, input.observedAt,
              `${input.executionKey}:recheck:${event.eventId}`, event);
            if (upsert.kind === "retryable-failure") {
              items.push({ targetId: target.targetId, kind: "failed", code: upsert.code, retryable: true });
              continue;
            }
            const refreshed = await dependencies.events.findAnnouncement({ target, disclosure });
            if (refreshed === undefined) {
              items.push({ targetId: target.targetId, kind: "skipped", receipt: upsert.kind });
              continue;
            }
            event = refreshed;
          }
        }
        // Provider absence/failure does not erase stored facts or block their lifecycle.
        if (event.status === "fixed") {
          if (incompleteFixedEvidence(event)) {
            items.push({ targetId: `event:${event.eventId}`, kind: "failed", code: "POSITION_HISTORY_INCOMPLETE", retryable: true });
            continue;
          }
          if (input.asOfDate < event.paymentDate) {
            items.push({
              targetId: `event:${event.eventId}`,
              kind: "skipped",
              receipt: "PAYMENT_DATE_NOT_REACHED",
            });
            continue;
          }
          const transition = await dependencies.events.transition({
            event,
            targetStatus: "paid",
            observedAt: input.observedAt,
            idempotencyKey: `${input.executionKey}:paid:${event.eventId}`,
          });
          items.push(
            transition.kind === "changed"
              ? lifecycleOutcome(event, transition.status, transition.aggregateVersion)
              : {
                  targetId: `event:${event.eventId}`,
                  kind: "skipped",
                  receipt: transition.code,
                },
          );
          continue;
        }
        // 접속 정산은 새벽에도 실행됩니다. 기준일 보유량은 서울 19시까지 변동될 수 있습니다.
        if (input.asOfDate < event.recordDate || !recordDateClosed(event.recordDate, input.observedAt)) {
          items.push({
            targetId: `event:${event.eventId}`,
            kind: "skipped",
            receipt: "RECORD_DATE_NOT_REACHED",
          });
          continue;
        }
        const observations = await dependencies.holdings.listPositionHistory({
          householdId: event.householdId,
          sourceAssetIds: event.sourceAssetIds,
          instrumentCode: event.instrumentCode,
        });
        const selected = selectNearestPositionSnapshots({
          instrumentCode: event.instrumentCode,
          recordDate: event.recordDate,
          snapshots: observations.filter(item => item.householdId === event.householdId && event.sourceAssetIds.includes(item.assetId)).map((observation) => ({
            assetId: observation.assetId,
            instrumentCode: observation.instrumentCode,
            snapshotDate: observation.snapshotDate,
            quantity: observation.quantity,
            observedAt: observation.observedAt,
            sourceVersion: observation.sourceVersion,
          })),
        });
        const historyFailure = positionHistoryFailure(event.sourceAssetIds, selected);
        if (historyFailure !== undefined) {
          items.push({
            targetId: `event:${event.eventId}`,
            kind: "skipped",
            receipt: historyFailure,
          });
          continue;
        }
        const evidence: DividendLifecycleEvidence[] = selected.map(
          (observation) => ({
            assetId: observation.assetId,
            snapshotDate: observation.snapshotDate,
            observedAt: observation.observedAt,
            sourceVersion: observation.sourceVersion,
            quantity: observation.quantity,
            selectionKind:
              observation.snapshotDate === event.recordDate ? "exact" : "nearest",
          }),
        );
        const eligibleQuantity = evidence.reduce((sum, item) => sum + item.quantity, 0);
        const fixed = await dependencies.events.transition({
          event,
          targetStatus: "fixed",
          observedAt: input.observedAt,
          eligibleQuantity,
          evidence,
          idempotencyKey: `${input.executionKey}:fixed:${event.eventId}`,
        });
        if (fixed.kind !== "changed") {
          items.push({
            targetId: `event:${event.eventId}`,
            kind: "skipped",
            receipt: fixed.code,
          });
          continue;
        }
        if (input.asOfDate < event.paymentDate) {
          items.push(lifecycleOutcome(event, fixed.status, fixed.aggregateVersion));
          continue;
        }
        const paid = await dependencies.events.transition({
          event: {
            ...event,
            status: "fixed",
            eligibleQuantity,
            totalAmount: Math.round(eligibleQuantity * event.perShareAmount),
            aggregateVersion: fixed.aggregateVersion,
          },
          targetStatus: "paid",
          observedAt: input.observedAt,
          idempotencyKey: `${input.executionKey}:paid:${event.eventId}`,
        });
        items.push(
          paid.kind === "changed"
            ? lifecycleOutcome(event, paid.status, paid.aggregateVersion)
            : lifecycleOutcome(event, fixed.status, fixed.aggregateVersion),
        );
      }
      if (page.nextCursor === undefined) {
        await dependencies.providerObservations.finalizeRun({
          executionKey: input.executionKey,
          observedAt: input.observedAt,
        });
      }
      return {
        items,
        ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
      };
    },
  };
}
