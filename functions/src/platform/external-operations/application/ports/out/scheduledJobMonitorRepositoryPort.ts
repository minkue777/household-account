import type {
  ExpectedScheduledOccurrence,
  JobIncident,
  JobMonitorResult,
  MonitoredJobRun,
} from "../in/scheduledJobMonitorInputPort";

export interface ScheduledJobMonitorRepositoryPort {
  listMonitorEntries(): Promise<readonly {
    readonly expected: ExpectedScheduledOccurrence;
    readonly run: MonitoredJobRun | undefined;
    readonly openIncident: JobIncident | undefined;
  }[]>;
  getRun(occurrenceId: string): Promise<MonitoredJobRun | undefined>;
  saveTransition(run: MonitoredJobRun, opening?: JobIncident): Promise<"stale" | "updated" | "opened">;
  getIncident(occurrenceId: string): Promise<JobIncident | undefined>;
  resolveIncident(incident: JobIncident): Promise<boolean>;
  getMonitorReceipt(monitorOccurrenceId: string): Promise<JobMonitorResult | undefined>;
  saveMonitorReceipt(result: JobMonitorResult): Promise<JobMonitorResult>;
}

export interface JobIncidentIdentityPort {
  forOccurrence(occurrenceId: string): string;
}
