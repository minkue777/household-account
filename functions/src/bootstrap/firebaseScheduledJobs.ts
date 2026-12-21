import { onSchedule } from "firebase-functions/v2/scheduler";
import { businessTask, enqueueBusinessJob, prepareAssetClosing } from "./firebaseBusinessTasks";
import { logger } from "firebase-functions";

import { db, REGION } from "../config";
import {
  scheduledFunctionTimeoutSeconds,
  scheduledJobDefinition,
} from "../operations/scheduling/scheduledJobDefinitions";
import { runScheduledJobMonitor } from "../operations/scheduling/scheduledJobMonitorRuntime";
import { createInstrumentCatalogScheduledPages } from "../operations/scheduling/instrumentCatalogScheduledPages";
import { seoulDate } from "../operations/scheduling/businessSchedule";
import { occurrenceFor } from "../operations/scheduling/scheduledOccurrence";
import { runTrackedScheduledJob } from "../operations/scheduling/trackedScheduledJob";
import { createRecurringScheduledPages } from "../operations/scheduling/recurringScheduledPages";

const monitorDefinition = scheduledJobDefinition("scheduled-job-monitor");
const recurringDefinition = scheduledJobDefinition("recurring-daily");

export async function instrumentCatalogDaily(scheduledFor: string, workerId: string) {
  const occurrence = occurrenceFor("instrument-catalog-daily", scheduledFor);
  const result = await runTrackedScheduledJob({
    database: db,
    request: {
      jobName: occurrence.jobName,
      scheduledFor: occurrence.scheduledFor,
      workerId,
      pages: createInstrumentCatalogScheduledPages({
        database: db,
        asOfDate: seoulDate(occurrence.scheduledFor),
        runId: occurrence.executionKey,
      }),
    },
  });
  if (result.status !== "COMPLETE") {
    throw new Error("INSTRUMENT_CATALOG_JOB_FAILED");
  }
}

export const runInstrumentCatalogDaily = businessTask(
  "instrument-catalog-daily", { memory: "1GiB" }, instrumentCatalogDaily,
);

export async function recurringDaily(scheduledFor: string, workerId: string) {
  const occurrence = occurrenceFor("recurring-daily", scheduledFor);
  const result = await runTrackedScheduledJob({
    database: db,
    request: {
      jobName: occurrence.jobName,
      scheduledFor: occurrence.scheduledFor,
      workerId,
      pages: createRecurringScheduledPages({
        database: db,
        asOfDate: seoulDate(occurrence.scheduledFor),
        processedAt: occurrence.scheduledFor,
        pageSize: recurringDefinition.pageSize,
      }),
    },
  });
  if (result.status !== "COMPLETE") {
    throw new Error("RECURRING_DAILY_JOB_FAILED");
  }
}

export const runRecurringDaily = businessTask(
  "recurring-daily", {}, recurringDaily,
);

export const scheduledJobMonitor = onSchedule(
  {
    schedule: monitorDefinition.cron,
    timeZone: "Asia/Seoul",
    region: REGION,
    timeoutSeconds: scheduledFunctionTimeoutSeconds(monitorDefinition),
    retryCount: 2,
    minBackoffSeconds: 30,
    maxBackoffSeconds: 120,
  },
  async (event) => {
    const result = await runScheduledJobMonitor({
      database: db,
      scheduledFor: event.scheduleTime,
      recoverMissing: occurrence => enqueueBusinessJob(occurrence, true),
    });
    logger.info("scheduled-job-monitor-heartbeat", {
      eventType: "SCHEDULED_JOB_MONITOR_HEARTBEAT",
      scheduledFor: event.scheduleTime,
      inspectedCount: result.inspectedOccurrenceIds.length,
      openedCount: result.openedIncidentIds.length,
      resolvedCount: result.resolvedIncidentIds.length,
    });
    await prepareAssetClosing(event.scheduleTime);
  },
);
