import { createScheduledJobMonitorApplication } from "../../src/platform/external-operations/application/scheduledJobMonitorApplication";
import type {
  ExpectedScheduledOccurrence,
  JobIncident,
  JobMonitorResult,
  MonitoredJobRun,
} from "../../src/platform/external-operations/public";

export function createScheduledJobMonitorFixture(fixture: {
  readonly expectedOccurrences: readonly ExpectedScheduledOccurrence[];
  readonly runs?: readonly MonitoredJobRun[];
  readonly incidents?: readonly JobIncident[];
}) {
  const expected = fixture.expectedOccurrences.map((entry) => ({ ...entry }));
  const runs = new Map(
    (fixture.runs ?? []).map((run) => [run.occurrenceId, { ...run }] as const),
  );
  const incidents = new Map(
    (fixture.incidents ?? []).map((incident) => [
      incident.occurrenceId,
      { ...incident },
    ] as const),
  );
  const receipts = new Map<string, JobMonitorResult>();

  const application = createScheduledJobMonitorApplication({
    repository: {
      async listMonitorEntries() {
        return expected.map(entry => {
          const incident = incidents.get(entry.occurrenceId);
          return {
            expected: entry,
            run: runs.get(entry.occurrenceId),
            openIncident: incident?.state === "OPEN" ? incident : undefined,
          };
        });
      },
      async getRun(occurrenceId) {
        const run = runs.get(occurrenceId);
        return run === undefined ? undefined : { ...run };
      },
      async saveTransition(run, opening) {
        runs.set(run.occurrenceId, { ...run });
        if (!opening || incidents.has(run.occurrenceId)) return "updated";
        incidents.set(run.occurrenceId, { ...opening });
        return "opened";
      },
      async getIncident(occurrenceId) {
        const incident = incidents.get(occurrenceId);
        return incident === undefined ? undefined : { ...incident };
      },
      async resolveIncident(incident) {
        const prior = incidents.get(incident.occurrenceId);
        if (prior?.state !== "OPEN") return false;
        incidents.set(incident.occurrenceId, { ...incident });
        return true;
      },
      async getMonitorReceipt(monitorOccurrenceId) {
        return receipts.get(monitorOccurrenceId);
      },
      async saveMonitorReceipt(result) {
        const saved = receipts.get(result.monitorOccurrenceId) ?? result;
        receipts.set(result.monitorOccurrenceId, saved);
        return saved;
      },
    },
    incidentIds: {
      forOccurrence: (occurrenceId) => `incident:${occurrenceId}`,
    },
  });

  return {
    ...application,
    monitorReceipts: () =>
      [...receipts.values()].map(({ monitorOccurrenceId, inspectedOccurrenceIds }) => ({
        monitorOccurrenceId,
        inspectedOccurrenceIds: [...inspectedOccurrenceIds],
      })),
  };
}
