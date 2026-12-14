import type * as firestore from "firebase-admin/firestore";
import { FieldValue } from "firebase-admin/firestore";

import { hasScheduledJobRecovered } from "../../../platform/external-operations/application/scheduledJobIncidentRecovery";
import type {
  ExpectedScheduledOccurrence,
  JobIncident,
  JobMonitorResult,
  MonitoredJobRun,
} from "../../../platform/external-operations/application/ports/in/scheduledJobMonitorInputPort";
import type { ScheduledJobMonitorRepositoryPort } from "../../../platform/external-operations/application/ports/out/scheduledJobMonitorRepositoryPort";
import type { ScheduledJobDefinition } from "../../../operations/scheduling/scheduledJobDefinitions";
import { firestoreTtlAfter } from "../shared/firestoreTtl";
import { asRecord, logIncident, operationsCollection, plusSeconds } from "./scheduledJobDocuments";
import {
  readScheduledJobStatusSummary,
  scheduledJobStatusSummaryReference,
  writeScheduledJobStatusSummary,
} from "./scheduledJobStatusSummary";

function requiredString(value: unknown, code: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new Error(code);
  return value;
}

function expectedFrom(data: Record<string, unknown>): ExpectedScheduledOccurrence {
  return {
    occurrenceId: requiredString(data.occurrenceId, "OCCURRENCE_ID_INVALID"),
    jobName: requiredString(data.jobName, "JOB_NAME_INVALID"),
    scheduledFor: requiredString(data.scheduledFor, "SCHEDULED_FOR_INVALID"),
    startGraceDeadlineAt: requiredString(
      data.startGraceDeadlineAt,
      "START_GRACE_DEADLINE_INVALID",
    ),
    executionDeadlineAt: requiredString(
      data.executionDeadlineAt,
      "EXECUTION_DEADLINE_INVALID",
    ),
  };
}

function toMonitoredRun(
  snapshot: firestore.DocumentSnapshot,
): MonitoredJobRun | undefined {
  if (!snapshot.exists) return undefined;
  const data = asRecord(snapshot.data());
  const expected = expectedFrom(data);
  return {
    ...expected,
    status: requiredString(data.status, "JOB_STATUS_INVALID") as MonitoredJobRun["status"],
    ...(typeof data.startedAt === "string" ? { startedAt: data.startedAt } : {}),
    ...(typeof data.lastHeartbeatAt === "string"
      ? { lastHeartbeatAt: data.lastHeartbeatAt }
      : {}),
    ...(typeof data.heartbeatDeadlineAt === "string"
      ? { heartbeatDeadlineAt: data.heartbeatDeadlineAt }
      : {}),
    ...(typeof data.lease === "object" && data.lease !== null
      ? { lease: data.lease as MonitoredJobRun["lease"] }
      : {}),
    ...(typeof data.checkpoint === "string" ? { checkpoint: data.checkpoint } : {}),
    completedTargetReceipts: Array.isArray(data.completedTargetReceipts)
      ? (data.completedTargetReceipts as string[])
      : [],
  };
}

export class FirebaseScheduledJobExpectationWriter {
  private readonly runs: firestore.CollectionReference;

  constructor(private readonly database: firestore.Firestore) {
    this.runs = operationsCollection(database, "scheduledJobRuns");
  }

  async ensure(input: {
    readonly occurrenceId: string;
    readonly definition: ScheduledJobDefinition;
    readonly scheduledFor: string;
    readonly executionKeyHash: string;
  }): Promise<void> {
    const reference = this.runs.doc(input.occurrenceId);
    await this.database.runTransaction(async (transaction) => {
      const current = await transaction.get(reference);
      if (current.exists) return;
      const summary = await transaction.get(scheduledJobStatusSummaryReference(this.database, input.definition.jobName));
      const expected = {
        schemaVersion: 1,
        occurrenceId: input.occurrenceId,
        runId: input.occurrenceId,
        jobName: input.definition.jobName,
        scheduledFor: input.scheduledFor,
        startGraceDeadlineAt: plusSeconds(
          input.scheduledFor,
          input.definition.startGraceSeconds,
        ),
        executionDeadlineAt: plusSeconds(
          input.scheduledFor,
          input.definition.executionDeadlineSeconds,
        ),
        executionKeyHash: input.executionKeyHash,
        status: "EXPECTED",
        completedTargetReceipts: [],
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      };
      transaction.create(reference, expected);
      writeScheduledJobStatusSummary(transaction, summary, expected, input.scheduledFor);
    });
  }
}

export class FirebaseScheduledJobMonitorRepository
  implements ScheduledJobMonitorRepositoryPort
{
  private readonly runs: firestore.CollectionReference;
  private readonly incidents: firestore.CollectionReference;
  private readonly receipts: firestore.CollectionReference;

  constructor(
    private readonly database: firestore.Firestore,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {
    this.runs = operationsCollection(database, "scheduledJobRuns");
    this.incidents = operationsCollection(database, "scheduledJobIncidents");
    this.receipts = operationsCollection(database, "scheduledJobMonitorReceipts");
  }

  async listExpectedOccurrences(): Promise<readonly ExpectedScheduledOccurrence[]> {
    const cutoff = new Date(Date.parse(this.now()) - 48 * 60 * 60 * 1_000).toISOString();
    const snapshot = await this.runs
      .where("scheduledFor", ">=", cutoff)
      .orderBy("scheduledFor", "asc")
      .get();
    const occurrences = new Map(snapshot.docs.map(document => [document.id, expectedFrom(asRecord(document.data()))]));
    // Open alarms must stay in the monitor set even after the 48-hour scan window.
    const open = await this.incidents.where("state", "==", "OPEN").get();
    for (const incident of open.docs) {
      const occurrenceId = (incident.data() as JobIncident).occurrenceId;
      if (occurrences.has(occurrenceId)) continue;
      const run = await this.runs.doc(occurrenceId).get();
      if (run.exists) occurrences.set(occurrenceId, expectedFrom(asRecord(run.data())));
    }
    return [...occurrences.values()];
  }

  async getRun(occurrenceId: string): Promise<MonitoredJobRun | undefined> {
    return toMonitoredRun(await this.runs.doc(occurrenceId).get());
  }

  async saveRun(run: MonitoredJobRun): Promise<boolean> {
    const reference = this.runs.doc(run.occurrenceId);
    return this.database.runTransaction(async transaction => {
      const snapshot = await transaction.get(reference);
      const current = snapshot.data();
      if (run.status === "MISSING") {
        if (snapshot.exists && current?.status !== "EXPECTED") return false;
      } else if (run.status === "OVERDUE") {
        if (current?.status !== "RUNNING" || current?.checkpoint !== run.checkpoint
          || current?.lastHeartbeatAt !== run.lastHeartbeatAt || current?.lease?.token !== run.lease?.token) return false;
      } else {
        // A monitor cannot manufacture a terminal execution result or clear its lease.
        return current?.status === run.status;
      }
      const summary = await transaction.get(scheduledJobStatusSummaryReference(this.database, run.jobName));
      transaction.set(reference,
      {
        occurrenceId: run.occurrenceId,
        jobName: run.jobName,
        scheduledFor: run.scheduledFor,
        startGraceDeadlineAt: run.startGraceDeadlineAt,
        executionDeadlineAt: run.executionDeadlineAt,
        status: run.status,
        ...(run.startedAt === undefined ? {} : { startedAt: run.startedAt }),
        ...(run.lastHeartbeatAt === undefined
          ? {}
          : { lastHeartbeatAt: run.lastHeartbeatAt }),
        ...(run.heartbeatDeadlineAt === undefined
          ? { heartbeatDeadlineAt: FieldValue.delete() }
          : { heartbeatDeadlineAt: run.heartbeatDeadlineAt }),
        ...(run.lease === undefined
          ? { lease: FieldValue.delete() }
          : { lease: run.lease }),
        ...(run.checkpoint === undefined
          ? {}
          : { checkpoint: run.checkpoint }),
        completedTargetReceipts: run.completedTargetReceipts,
        terminalAt: FieldValue.delete(),
        expiresAt: FieldValue.delete(),
        schemaVersion: 1,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true },
      );
      writeScheduledJobStatusSummary(transaction, summary, { ...current, ...run }, this.now());
      return true;
    });
  }

  async getIncident(occurrenceId: string): Promise<JobIncident | undefined> {
    const snapshot = await this.incidents.doc(occurrenceId).get();
    return snapshot.exists ? (snapshot.data() as JobIncident) : undefined;
  }

  async saveIncident(incident: JobIncident): Promise<void> {
    const reference = this.incidents.doc(incident.occurrenceId);
    const saved = await this.database.runTransaction(async transaction => {
      const previous = await transaction.get(reference);
      const currentRun = (await transaction.get(this.runs.doc(incident.occurrenceId))).data();
      const jobName = currentRun?.jobName;
      const summary = typeof jobName === 'string' ? readScheduledJobStatusSummary(
        (await transaction.get(scheduledJobStatusSummaryReference(this.database, jobName))).data(),
      ) : undefined;
      if (incident.state === "OPEN" && (previous.exists ||
        hasScheduledJobRecovered(incident, currentRun ?? {}) ||
        (summary?.latestSuccessfulRun && hasScheduledJobRecovered(incident, summary.latestSuccessfulRun)))) return false;
      if (incident.state === "RESOLVED" && previous.data()?.state !== "OPEN") return false;
      transaction.set(reference, {
        ...incident,
        ...(incident.state === "RESOLVED" && incident.resolvedAt !== undefined
          ? { terminalAt: incident.resolvedAt, expiresAt: firestoreTtlAfter(incident.resolvedAt) }
          : { terminalAt: FieldValue.delete(), expiresAt: FieldValue.delete() }),
        schemaVersion: 1, updatedAt: FieldValue.serverTimestamp(),
        ...(previous.exists ? {} : { createdAt: FieldValue.serverTimestamp() }),
      }, { merge: true });
      return true;
    });
    if (saved) logIncident(incident);
  }

  async getMonitorReceipt(
    monitorOccurrenceId: string,
  ): Promise<JobMonitorResult | undefined> {
    const snapshot = await this.receipts.doc(monitorOccurrenceId).get();
    return snapshot.exists ? (snapshot.data() as JobMonitorResult) : undefined;
  }

  async saveMonitorReceipt(result: JobMonitorResult): Promise<void> {
    const terminalAt = this.now();
    await this.database.runTransaction(async transaction => {
      const summary = await transaction.get(scheduledJobStatusSummaryReference(this.database, 'scheduled-job-monitor'));
      transaction.set(this.receipts.doc(result.monitorOccurrenceId), {
        ...result, terminalAt, expiresAt: firestoreTtlAfter(terminalAt), schemaVersion: 1, createdAt: FieldValue.serverTimestamp(),
      });
      writeScheduledJobStatusSummary(transaction, summary, { occurrenceId: result.monitorOccurrenceId,
        jobName: 'scheduled-job-monitor', scheduledFor: terminalAt, status: 'COMPLETE' }, terminalAt);
    });
  }
}
