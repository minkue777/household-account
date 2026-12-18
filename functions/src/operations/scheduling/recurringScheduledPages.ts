import { createHash } from "node:crypto";

import type * as firestore from "firebase-admin/firestore";

import { isDevicePilot } from "../../adapters/firebase/privacy/devicePilot";
import { FirebaseRecurringFinanceUnitOfWork } from "../../adapters/firebase/recurring/firebaseRecurringFinanceUnitOfWork";
import { createRecurringSchedulerWorkflowApplication } from "../../contexts/household-finance/recurring/application/recurringSchedulerWorkflowApplication";
import type { ProcessRecurringTargetResult } from "../../contexts/household-finance/recurring/application/ports/in/recurringSchedulerWorkflowInputPort";
import type {
  ScheduledFeaturePagePort,
  ScheduledTargetOutcome,
} from "../../platform/external-operations/application/ports/out/scheduledJobExecutionPorts";
import { resolveSeoulMonthBoundary } from "../../platform/shared-kernel/public";
import { scheduledJobDefinition } from "./scheduledJobDefinitions";

const COMPLETE_CHECKPOINT = "recurring:complete";

function hash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function targetOutcome(result: ProcessRecurringTargetResult): ScheduledTargetOutcome {
  const targetId = `${result.planId}:${
    result.kind === "no-data"
      ? result.targetMonth ?? result.reason
      : result.targetMonth
  }`;
  if (result.kind === "created") {
    return {
      targetId,
      outcome: { kind: "SUCCEEDED", receipt: result.ledgerTransactionId },
    };
  }
  if (result.kind === "already-processed") {
    return {
      targetId,
      outcome: { kind: "SKIPPED", receipt: result.ledgerTransactionId },
    };
  }
  if (result.kind === "no-data") {
    return {
      targetId,
      outcome: { kind: "SKIPPED", receipt: result.reason },
    };
  }
  return {
    targetId,
    outcome: { kind: "FAILED", code: result.code, retryable: true },
  };
}

export function createRecurringScheduledPages(input: {
  readonly database: firestore.Firestore;
  readonly householdId?: string;
  readonly asOfDate: string;
  readonly processedAt: string;
  readonly pageSize: number;
}): ScheduledFeaturePagePort {
  const application = createRecurringSchedulerWorkflowApplication({
    unitOfWork: new FirebaseRecurringFinanceUnitOfWork(input.database, input.householdId),
    clock: {
      now: () => input.processedAt,
      localDate: () => input.asOfDate,
    },
    ids: {
      transactionId: (executionKey) => `recurring-${hash(executionKey)}`,
      eventId: (executionKey, eventType) =>
        hash(`${executionKey}\u0000${eventType}`),
    },

  });

  return {
    async nextPage(checkpoint) {
      if (checkpoint === COMPLETE_CHECKPOINT) return undefined;
      const result = await application.processDue({
        actor: { kind: "system", capabilities: ["recurring.process"] },
        asOfDate: input.asOfDate,
        householdZoneId: "Asia/Seoul",
        ...(checkpoint === undefined ? {} : { checkpoint }),
        limit: input.pageSize,
      });
      if (result.kind === "validation-error") {
        throw new Error(result.code);
      }
      if (result.kind === "retryable-failure") {
        return {
          ...(checkpoint === undefined ? {} : { checkpointBefore: checkpoint }),
          checkpointAfter: COMPLETE_CHECKPOINT,
          targets: [
            {
              targetId: `recurring-page:${checkpoint ?? "start"}`,
              outcome: {
                kind: "FAILED",
                code: result.code,
                retryable: true,
              },
            },
          ],
        };
      }
      return {
        ...(checkpoint === undefined ? {} : { checkpointBefore: checkpoint }),
        checkpointAfter:
          result.kind === "partial-failure" || result.completed
            ? COMPLETE_CHECKPOINT
            : result.nextCheckpoint,
        terminal: result.kind === "partial-failure" || result.completed,
        targets: result.results.map(targetOutcome),
      };
    },
  };
}

/** 자정 예약과 같은 월별 실행 키를 사용합니다. 중단되면 다음 접속이나 자정에 미처리 월부터 이어집니다. */
export async function settleRecurringOnDeviceVisit(
  database: firestore.Firestore, householdId: string, now = new Date(), maxCreated = Infinity,
): Promise<number> {
  if (!await isDevicePilot(database, householdId)) return 0;
  const processedAt = now.toISOString();
  const { localDate } = resolveSeoulMonthBoundary({ instant: processedAt, zoneId: "Asia/Seoul" });
  const { pageSize, maxPagesPerOccurrence } = scheduledJobDefinition("recurring-daily");
  let created = 0;
  let checkpoint: string | undefined;
  for (let i = 0; i < maxPagesPerOccurrence; i++) {
    const pages = createRecurringScheduledPages({ database, householdId, asOfDate: localDate, processedAt,
      pageSize: Math.min(pageSize, maxCreated - created) });
    const page = await pages.nextPage(checkpoint);
    if (!page) return created;
    for (const { outcome } of page.targets) {
      if (outcome.kind === "FAILED") throw new Error(outcome.code);
      if (outcome.kind === "SUCCEEDED") created++;
    }
    if (page.terminal || created >= maxCreated) return created;
    if (!page.checkpointAfter || page.checkpointAfter === checkpoint) break;
    checkpoint = page.checkpointAfter;
  }
  throw new Error("RECURRING_VISIT_INCOMPLETE");
}
