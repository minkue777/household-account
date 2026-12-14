import { createHash, randomUUID } from "node:crypto";

import type * as firestore from "firebase-admin/firestore";
import { FieldValue } from "firebase-admin/firestore";
import { logger } from "firebase-functions";

import { hasScheduledJobRecovered } from "../../../platform/external-operations/application/scheduledJobIncidentRecovery";
import type {
  JobExecutionResult,
  JobRun,
  RunScheduledJobCommand,
} from "../../../platform/external-operations/application/ports/in/scheduledJobExecutionInputPort";
import type { JobIncident } from "../../../platform/external-operations/application/ports/in/scheduledJobMonitorInputPort";
import type {
  JobExecutionClockPort,
  JobExecutionIdentityPort,
  JobExecutionObservationPort,
  ScheduledJobRunRepositoryPort,
} from "../../../platform/external-operations/application/ports/out/scheduledJobExecutionPorts";
import type { JobIncidentIdentityPort } from "../../../platform/external-operations/application/ports/out/scheduledJobMonitorRepositoryPort";
import { firestoreTtlAfter } from "../shared/firestoreTtl";
import { asRecord, logIncident, operationsCollection, plusSeconds } from "./scheduledJobDocuments";
import { scheduledJobStatusSummaryReference, writeScheduledJobStatusSummary } from "./scheduledJobStatusSummary";

export { FirebaseScheduledJobExpectationWriter, FirebaseScheduledJobMonitorRepository } from "./firebaseScheduledJobMonitor";

function toExecutionRun(snapshot: firestore.DocumentSnapshot): JobRun | undefined {
  if (!snapshot.exists) return undefined;
  const data = asRecord(snapshot.data());
  if (data.status === "EXPECTED" || data.status === "MISSING") return undefined;
  if (
    typeof data.runId !== "string" ||
    typeof data.jobName !== "string" ||
    typeof data.executionKey !== "string" ||
    typeof data.status !== "string" ||
    !Array.isArray(data.targets) ||
    typeof data.totals !== "object" ||
    data.totals === null
  ) {
    throw new Error("SCHEDULED_JOB_RUN_INVALID");
  }
  return {
    runId: data.runId,
    jobName: data.jobName,
    executionKey: data.executionKey,
    status: data.status as JobRun["status"],
    ...(typeof data.lastLeaseAttempt === "number" ? { attempt: data.lastLeaseAttempt } : {}),
    ...(typeof data.checkpoint === "string" ? { checkpoint: data.checkpoint } : {}),
    ...(typeof data.lastHeartbeatAt === "string"
      ? { lastHeartbeatAt: data.lastHeartbeatAt }
      : {}),
    ...(typeof data.lease === "object" && data.lease !== null
      ? { lease: data.lease as JobRun["lease"] }
      : {}),
    targets: data.targets as unknown as JobRun["targets"],
    totals: data.totals as JobRun["totals"],
  };
}

function toExecutionResult(
  snapshot: firestore.DocumentSnapshot,
): JobExecutionResult | undefined {
  if (!snapshot.exists) return undefined;
  return snapshot.data() as JobExecutionResult;
}

function activeLeaseToken(data: Record<string, unknown>): string | undefined {
  if (typeof data.lease !== "object" || data.lease === null) return undefined;
  const token = (data.lease as Record<string, unknown>).token;
  return typeof token === "string" ? token : undefined;
}

function leaseExpired(data: Record<string, unknown>, now: string): boolean {
  if (typeof data.lease !== "object" || data.lease === null) return true;
  const expiresAt = (data.lease as Record<string, unknown>).expiresAt;
  return typeof expiresAt !== "string" || Date.parse(expiresAt) <= Date.parse(now);
}

export class FirebaseScheduledJobExecutionRepository
  implements ScheduledJobRunRepositoryPort
{
  private readonly runs: firestore.CollectionReference;
  private readonly results: firestore.CollectionReference;

  constructor(
    private readonly database: firestore.Firestore,
    private readonly now: () => string = () => new Date().toISOString(),
    private readonly heartbeatTimeoutSeconds = 300,
  ) {
    if (
      !Number.isSafeInteger(heartbeatTimeoutSeconds) ||
      heartbeatTimeoutSeconds <= 0
    ) {
      throw new Error("HEARTBEAT_TIMEOUT_INVALID");
    }
    this.runs = operationsCollection(database, "scheduledJobRuns");
    this.results = operationsCollection(database, "scheduledJobResults");
  }

  async findByExecutionKey(executionKey: string): Promise<JobRun | undefined> {
    const snapshot = await this.runs
      .where("executionKey", "==", executionKey)
      .limit(2)
      .get();
    if (snapshot.size > 1) throw new Error("SCHEDULED_JOB_EXECUTION_KEY_CONFLICT");
    return snapshot.empty ? undefined : toExecutionRun(snapshot.docs[0]);
  }

  async getRun(runId: string): Promise<JobRun | undefined> {
    return toExecutionRun(await this.runs.doc(runId).get());
  }

  async saveRun(run: JobRun): Promise<void> {
    if (run.status !== "RUNNING" && run.status !== "OVERDUE") {
      throw new Error("SCHEDULED_JOB_COMPLETION_REQUIRED");
    }
    return this.writeRun(run);
  }

  async completeRun(
    run: JobRun,
    result: JobExecutionResult,
    leaseToken: string,
  ): Promise<void> {
    if (
      run.runId !== result.runId || run.status !== result.status ||
      run.jobName !== result.jobName || run.lease !== undefined
    ) throw new Error("SCHEDULED_JOB_COMPLETION_INVALID");
    return this.writeRun(run, { result, leaseToken });
  }

  private async writeRun(
    run: JobRun,
    completion?: { readonly result: JobExecutionResult; readonly leaseToken: string },
  ): Promise<void> {
    const reference = this.runs.doc(run.runId);
    const resolvedIncidents = await this.database.runTransaction(async (transaction) => {
      const current = await transaction.get(reference);
      const summary = await transaction.get(scheduledJobStatusSummaryReference(this.database, run.jobName));
      const openIncidents = completion === undefined ? undefined : await transaction.get(
        operationsCollection(this.database, "scheduledJobIncidents").where("state", "==", "OPEN"),
      );
      const stored = current.exists ? asRecord(current.data()) : undefined;
      if (completion !== undefined && (
        stored === undefined ||
        activeLeaseToken(stored) !== completion.leaseToken ||
        leaseExpired(stored, this.now()) ||
        (stored.status !== "RUNNING" && stored.status !== "OVERDUE")
      )) throw new Error("SCHEDULED_JOB_STALE_LEASE");
      if (completion === undefined && stored !== undefined) {
        const currentToken = activeLeaseToken(stored);
        const incomingToken = run.lease?.token;
        const incomingAttempt = run.lease?.attempt ?? 0;
        if (currentToken !== undefined && currentToken !== incomingToken && !leaseExpired(stored, this.now())) {
          throw new Error("SCHEDULED_JOB_RUN_ALREADY_CLAIMED");
        }
        if (
          stored.status === "COMPLETE" ||
          (typeof stored.lastLeaseAttempt === "number" &&
            (incomingAttempt < stored.lastLeaseAttempt ||
              (currentToken !== incomingToken && incomingAttempt <= stored.lastLeaseAttempt))) ||
          (currentToken !== undefined && currentToken === incomingToken && leaseExpired(stored, this.now()))
        ) throw new Error("SCHEDULED_JOB_STALE_LEASE");
      }
      const terminalAt = typeof stored?.terminalAt === "string" ? stored.terminalAt : this.now();
      transaction.set(
        reference,
        {
          runId: run.runId,
          jobName: run.jobName,
          executionKey: run.executionKey,
          status: run.status,
          ...(run.checkpoint === undefined
            ? { checkpoint: FieldValue.delete() }
            : { checkpoint: run.checkpoint }),
          ...(run.lease === undefined
            ? { lease: FieldValue.delete() }
            : { lease: run.lease, lastLeaseAttempt: run.lease.attempt }),
          targets: run.targets,
          totals: run.totals,
          completedTargetReceipts: run.targets
            .filter(({ kind }) => kind === "SUCCEEDED" || kind === "SKIPPED")
            .map(({ targetIdHash }) => targetIdHash),
          ...(run.status === "RUNNING" &&
          (!stored || stored.status === "EXPECTED" || stored.status === "MISSING")
            ? { startedAt: this.now() }
            : {}),
          ...(run.lastHeartbeatAt === undefined
            ? {}
            : {
                lastHeartbeatAt: run.lastHeartbeatAt,
                heartbeatDeadlineAt: plusSeconds(
                  run.lastHeartbeatAt,
                  this.heartbeatTimeoutSeconds,
                ),
              }),
          ...(run.status === "COMPLETE"
            ? {
                terminalAt,
                expiresAt: firestoreTtlAfter(terminalAt),
              }
            : {
                terminalAt: FieldValue.delete(),
                expiresAt: FieldValue.delete(),
              }),
          updatedAt: FieldValue.serverTimestamp(),
          ...(current.exists ? {} : { createdAt: FieldValue.serverTimestamp() }),
        },
        { merge: true },
      );
      const nextRun = { ...stored, ...run };
      writeScheduledJobStatusSummary(transaction, summary, nextRun, completion?.result.finishedAt ?? this.now());
      const resolved: JobIncident[] = [];
      if (completion !== undefined) {
        const result = completion.result;
        transaction.set(this.results.doc(result.runId), {
          ...result,
          schemaVersion: 1,
          updatedAt: FieldValue.serverTimestamp(),
          ...(result.status === "COMPLETE" ? {
            terminalAt: result.finishedAt,
            expiresAt: firestoreTtlAfter(result.finishedAt),
          } : {}),
        });
        for (const document of openIncidents?.docs ?? []) {
          const incident = document.data() as JobIncident;
          if (!hasScheduledJobRecovered(incident, nextRun)) continue;
          const recovery = { ...incident, state: "RESOLVED" as const,
            resolvedAt: result.finishedAt, alertResolveCount: incident.alertResolveCount + 1 };
          transaction.set(document.ref, { ...recovery, recoveryOccurrenceId: run.runId,
            terminalAt: result.finishedAt, expiresAt: firestoreTtlAfter(result.finishedAt),
            updatedAt: FieldValue.serverTimestamp() }, { merge: true });
          resolved.push(recovery);
        }
      }
      return resolved;
    });
    for (const incident of resolvedIncidents) logIncident(incident);
  }

  async getResult(runId: string): Promise<JobExecutionResult | undefined> {
    return toExecutionResult(await this.results.doc(runId).get());
  }
}

export class Sha256ScheduledJobIdentity
  implements JobExecutionIdentityPort, JobIncidentIdentityPort
{
  runId(command: RunScheduledJobCommand): string {
    return `${command.jobName}:${this.hash(command.executionKey).slice(0, 40)}`;
  }

  leaseToken(runId: string, attempt: number): string {
    return this.hash(`${runId}:${attempt}:${randomUUID()}`);
  }

  hash(value: string): string {
    return createHash("sha256").update(value, "utf8").digest("hex");
  }

  forOccurrence(occurrenceId: string): string {
    return `scheduled-job:${this.hash(occurrenceId).slice(0, 40)}`;
  }
}

export class SystemScheduledJobClock implements JobExecutionClockPort {
  now(): string {
    return new Date().toISOString();
  }
}

export class StructuredJobExecutionObservation
  implements JobExecutionObservationPort
{
  record(input: Parameters<JobExecutionObservationPort["record"]>[0]): void {
    const observation = {
      eventType: "SCHEDULED_JOB_OUTCOME",
      ...input,
    };
    if (input.status === "COMPLETE") {
      logger.info("scheduled-job-outcome", observation);
    } else {
      logger.error("scheduled-job-outcome", observation);
    }
  }
}
