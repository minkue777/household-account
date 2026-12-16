import type * as firestore from "firebase-admin/firestore";
import { FieldValue, GrpcStatus } from "firebase-admin/firestore";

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

const MONITORED_RUN_FIELDS = [
  "occurrenceId", "jobName", "scheduledFor", "startGraceDeadlineAt", "executionDeadlineAt",
  "status", "startedAt", "lastHeartbeatAt", "heartbeatDeadlineAt", "lease", "checkpoint", "completedTargetReceipts",
];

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

interface ScheduledExpectation {
  readonly occurrenceId: string;
  readonly definition: ScheduledJobDefinition;
  readonly scheduledFor: string;
  readonly executionKeyHash: string;
}

export class FirebaseScheduledJobExpectationWriter {
  private readonly runs: firestore.CollectionReference;

  constructor(private readonly database: firestore.Firestore) {
    this.runs = operationsCollection(database, "scheduledJobRuns");
  }

  async ensure(input: ScheduledExpectation): Promise<MonitoredJobRun> {
    const reference = this.runs.doc(input.occurrenceId);
    return this.database.runTransaction(async (transaction) => {
      const current = await transaction.get(reference);
      const existing = toMonitoredRun(current);
      if (existing) return existing;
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
        status: "EXPECTED" as const,
        completedTargetReceipts: [],
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      };
      transaction.create(reference, expected);
      writeScheduledJobStatusSummary(transaction, summary, expected, input.scheduledFor);
      return { ...expectedFrom(expected), status: expected.status, completedTargetReceipts: [] };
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
    private readonly scheduled: readonly ScheduledExpectation[] = [],
  ) {
    this.runs = operationsCollection(database, "scheduledJobRuns");
    this.incidents = operationsCollection(database, "scheduledJobIncidents");
    this.receipts = operationsCollection(database, "scheduledJobMonitorReceipts");
  }

  async listMonitorEntries() {
    const cutoff = new Date(Date.parse(this.now()) - 48 * 60 * 60 * 1_000).toISOString();
    const [snapshot, open] = await Promise.all([
      this.runs.where("scheduledFor", ">=", cutoff).orderBy("scheduledFor", "asc")
        .select(...MONITORED_RUN_FIELDS).get(),
      this.incidents.where("state", "==", "OPEN").get(),
    ]);
    const runs = new Map(snapshot.docs.map(document => [document.id, toMonitoredRun(document)!]));
    // Only missing occurrences require a transaction. A worker may have started since the scan.
    const writer = new FirebaseScheduledJobExpectationWriter(this.database);
    for (const item of this.scheduled) {
      if (!runs.has(item.occurrenceId)) runs.set(item.occurrenceId, await writer.ensure(item));
    }
    // Open alarms must stay in the monitor set even after the 48-hour scan window.
    const incidents = new Map(open.docs.map(document => {
      const incident = document.data() as JobIncident;
      return [incident.occurrenceId, incident] as const;
    }));
    const older = [...incidents.keys()].filter(id => !runs.has(id));
    if (older.length > 0) {
      const previous = await this.database.getAll(
        ...older.map(id => this.runs.doc(id)), { fieldMask: MONITORED_RUN_FIELDS },
      );
      for (const snapshot of previous) {
        const run = toMonitoredRun(snapshot);
        if (run) runs.set(run.occurrenceId, run);
      }
    }
    return [...runs.values()]
      .sort((a, b) => a.scheduledFor.localeCompare(b.scheduledFor) || a.occurrenceId.localeCompare(b.occurrenceId))
      .map(run => ({ expected: run, run, openIncident: incidents.get(run.occurrenceId) }));
  }

  async getRun(occurrenceId: string): Promise<MonitoredJobRun | undefined> {
    return toMonitoredRun(await this.runs.doc(occurrenceId).get());
  }

  async saveTransition(run: MonitoredJobRun, opening?: JobIncident): Promise<"stale" | "updated" | "opened"> {
    if (opening && (opening.state !== "OPEN" || opening.occurrenceId !== run.occurrenceId)) {
      throw new Error("SCHEDULED_JOB_INCIDENT_MISMATCH");
    }
    const reference = this.runs.doc(run.occurrenceId);
    const result = await this.database.runTransaction(async transaction => {
      const [snapshot, summary, previous] = await transaction.getAll(
        reference, scheduledJobStatusSummaryReference(this.database, run.jobName),
        ...(opening ? [this.incidents.doc(run.occurrenceId)] : []),
      );
      const current = snapshot.data();
      if (run.status === "MISSING") {
        if (snapshot.exists && current?.status !== "EXPECTED") return "stale";
      } else if (run.status === "OVERDUE") {
        if (current?.status !== "RUNNING" || current?.checkpoint !== run.checkpoint
          || current?.lastHeartbeatAt !== run.lastHeartbeatAt || current?.lease?.token !== run.lease?.token) return "stale";
      } else {
        // A monitor cannot manufacture a terminal execution result or clear its lease.
        return "stale";
      }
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
      // 실행만 전환되면 다음 감시에서 누락·지연을 다시 판정할 수 없으므로 장애도 함께 저장합니다.
      if (!opening || previous.exists) return "updated";
      const success = readScheduledJobStatusSummary(summary.data())?.latestSuccessfulRun;
      if (success && hasScheduledJobRecovered(opening, success)) return "updated";
      transaction.create(previous.ref, {
        ...opening, schemaVersion: 1, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
      });
      return "opened";
    });
    if (result === "opened" && opening) logIncident(opening);
    return result;
  }

  async getIncident(occurrenceId: string): Promise<JobIncident | undefined> {
    const snapshot = await this.incidents.doc(occurrenceId).get();
    return snapshot.exists ? (snapshot.data() as JobIncident) : undefined;
  }

  async resolveIncident(incident: JobIncident): Promise<boolean> {
    if (incident.state !== "RESOLVED" || incident.resolvedAt === undefined) return false;
    const terminalAt = incident.resolvedAt;
    const reference = this.incidents.doc(incident.occurrenceId);
    const saved = await this.database.runTransaction(async transaction => {
      if ((await transaction.get(reference)).data()?.state !== "OPEN") return false;
      transaction.set(reference, {
        ...incident, terminalAt, expiresAt: firestoreTtlAfter(terminalAt),
        schemaVersion: 1, updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
      return true;
    });
    if (saved) logIncident(incident);
    return saved;
  }

  async getMonitorReceipt(
    monitorOccurrenceId: string,
  ): Promise<JobMonitorResult | undefined> {
    // 최초 실행과 같은 결과만 돌려주고 만료 시각 등 저장 정보는 영수증에만 둡니다.
    const [snapshot] = await this.database.getAll(this.receipts.doc(monitorOccurrenceId), {
      fieldMask: ["kind", "monitorOccurrenceId", "inspectedOccurrenceIds", "transitions", "openedIncidentIds", "resolvedIncidentIds"],
    });
    return snapshot.exists ? (snapshot.data() as JobMonitorResult) : undefined;
  }

  async saveMonitorReceipt(result: JobMonitorResult): Promise<JobMonitorResult> {
    const terminalAt = this.now();
    try {
      await this.database.runTransaction(async transaction => {
        const summary = await transaction.get(scheduledJobStatusSummaryReference(this.database, 'scheduled-job-monitor'));
        transaction.create(this.receipts.doc(result.monitorOccurrenceId), {
          ...result, terminalAt, expiresAt: firestoreTtlAfter(terminalAt), schemaVersion: 1, createdAt: FieldValue.serverTimestamp(),
        });
        writeScheduledJobStatusSummary(transaction, summary, { occurrenceId: result.monitorOccurrenceId,
          jobName: 'scheduled-job-monitor', scheduledFor: terminalAt, status: 'COMPLETE' }, terminalAt);
      });
      return result;
    } catch (error) {
      // 같은 예약을 동시에 검사해도 먼저 확정된 결과와 만료 시각을 유지합니다.
      if ((error as { code?: number } | null)?.code !== GrpcStatus.ALREADY_EXISTS) throw error;
      const saved = await this.getMonitorReceipt(result.monitorOccurrenceId);
      if (!saved) throw error;
      return saved;
    }
  }
}
