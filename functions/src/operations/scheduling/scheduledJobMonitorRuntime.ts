import type * as firestore from "firebase-admin/firestore";

import {
  FirebaseScheduledJobMonitorRepository,
  Sha256ScheduledJobIdentity,
} from "../../adapters/firebase/operations/firebaseScheduledJobStores";
import { createScheduledJobMonitorApplication } from "../../platform/external-operations/application/scheduledJobMonitorApplication";
import type { JobMonitorResult } from "../../platform/external-operations/application/ports/in/scheduledJobMonitorInputPort";
import { resolveSeoulMonthBoundary } from "../../platform/shared-kernel/seoulDateTime";
import {
  loadScheduledJobDefinitions,
  scheduledJobDefinition,
  type ScheduledJobDefinitionSet,
} from "./scheduledJobDefinitions";
import {
  expectedBusinessOccurrences,
  occurrenceFor,
  type ScheduledOccurrence,
} from "./scheduledOccurrence";

export async function runScheduledJobMonitor(input: {
  readonly database: firestore.Firestore;
  readonly scheduledFor: string;
  readonly observedAt?: string;
  readonly definitions?: ScheduledJobDefinitionSet;
  readonly recoverMissing?: (occurrence: ScheduledOccurrence) => Promise<void>;
}): Promise<JobMonitorResult> {
  const definitions = input.definitions ?? loadScheduledJobDefinitions();
  const observedAt = input.observedAt ?? new Date().toISOString();
  const identity = new Sha256ScheduledJobIdentity();
  const localDate = (instant: string) => resolveSeoulMonthBoundary({ instant, zoneId: definitions.timezone }).localDate;
  const today = localDate(observedAt);
  const latest = new Map<string, { occurrenceId: string; occurrence: ScheduledOccurrence }>();
  const scheduled = expectedBusinessOccurrences({
    observedAt,
    lookbackHours: 48,
    definitions,
  }).map(occurrence => {
    const definition = scheduledJobDefinition(occurrence.jobName, definitions);
    const command = {
      jobName: occurrence.jobName,
      executionKey: occurrence.executionKey,
      workerId: "expectation-materializer",
      scheduledFor: occurrence.scheduledFor,
      deadlineAt: new Date(
        Date.parse(occurrence.scheduledFor) +
          definition.executionDeadlineSeconds * 1_000,
      ).toISOString(),
    };
    const occurrenceId = identity.runId(command);
    // 시간순으로 본 오늘의 마지막 예약만 복구합니다. 마감은 익일 시세로 재평가하지 않습니다.
    if (input.recoverMissing && occurrence.jobName !== "asset-valuation-daily" && localDate(occurrence.scheduledFor) === today) {
      latest.set(occurrence.jobName, { occurrenceId, occurrence });
    }
    return {
      occurrenceId,
      definition,
      scheduledFor: occurrence.scheduledFor,
      executionKeyHash: identity.hash(occurrence.executionKey),
    };
  });

  const monitorOccurrence = occurrenceFor(
    "scheduled-job-monitor",
    input.scheduledFor,
  );
  const monitorOccurrenceId = identity.runId({
    jobName: monitorOccurrence.jobName,
    executionKey: monitorOccurrence.executionKey,
    workerId: "scheduled-job-monitor",
    scheduledFor: monitorOccurrence.scheduledFor,
    deadlineAt: monitorOccurrence.scheduledFor,
  });
  const application = createScheduledJobMonitorApplication({
    repository: new FirebaseScheduledJobMonitorRepository(input.database, () => observedAt, scheduled),
    incidentIds: identity,
    async recoverMissing(expected) {
      const current = latest.get(expected.jobName);
      if (current?.occurrenceId === expected.occurrenceId && current.occurrence.scheduledFor === expected.scheduledFor) {
        await input.recoverMissing?.(current.occurrence);
      }
    },
  });
  return application.detectMissingOrOverdueRuns({
    monitorOccurrenceId,
    observedAt,
  });
}
