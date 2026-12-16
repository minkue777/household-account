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
  saveRun(run: MonitoredJobRun): Promise<boolean | void>;
  getIncident(occurrenceId: string): Promise<JobIncident | undefined>;
  saveIncident(incident: JobIncident): Promise<boolean>;
  getMonitorReceipt(monitorOccurrenceId: string): Promise<JobMonitorResult | undefined>;
  saveMonitorReceipt(result: JobMonitorResult): Promise<void>;
}

export interface JobIncidentIdentityPort {
  forOccurrence(occurrenceId: string): string;
}
