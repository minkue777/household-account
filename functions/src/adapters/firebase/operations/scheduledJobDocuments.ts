import type * as firestore from "firebase-admin/firestore";
import { logger } from "firebase-functions";
import type { JobIncident } from "../../../platform/external-operations/application/ports/in/scheduledJobMonitorInputPort";

const OPERATIONS_DOCUMENT = "runtime";

export function operationsCollection(
  database: firestore.Firestore,
  name: string,
): firestore.CollectionReference {
  return database.collection("operations").doc(OPERATIONS_DOCUMENT).collection(name);
}

export function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("SCHEDULED_JOB_DOCUMENT_INVALID");
  }
  return value as Record<string, unknown>;
}

export function plusSeconds(value: string, seconds: number): string {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error("SCHEDULED_FOR_INVALID");
  return new Date(parsed + seconds * 1_000).toISOString();
}

export function logIncident(incident: JobIncident): void {
  const log = { severity: incident.state === "OPEN" ? "ERROR" : "INFO",
    eventType: incident.state === "OPEN" ? "SCHEDULED_JOB_INCIDENT_OPENED" : "SCHEDULED_JOB_INCIDENT_RESOLVED",
    incidentId: incident.incidentId, occurrenceId: incident.occurrenceId, reason: incident.reason,
    observedAt: incident.resolvedAt ?? incident.openedAt };
  if (incident.state === "OPEN") logger.error("scheduled-job-incident", log);
  else logger.info("scheduled-job-incident-resolved", log);
}
