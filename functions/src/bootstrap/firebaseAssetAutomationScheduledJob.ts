import { businessTask } from "./firebaseBusinessTasks";

import { db } from "../config";
import { createAssetAutomationScheduledPages } from "../operations/scheduling/assetAutomationScheduledPages";
import { scheduledJobDefinition } from "../operations/scheduling/scheduledJobDefinitions";
import { seoulDate } from "../operations/scheduling/businessSchedule";
import { occurrenceFor } from "../operations/scheduling/scheduledOccurrence";
import { runTrackedScheduledJob } from "../operations/scheduling/trackedScheduledJob";

const definition = scheduledJobDefinition("asset-automation-daily");

export async function assetAutomationDaily(scheduledFor: string, workerId: string) {
  const occurrence = occurrenceFor("asset-automation-daily", scheduledFor);
  const result = await runTrackedScheduledJob({
    database: db,
    request: {
      jobName: occurrence.jobName,
      scheduledFor: occurrence.scheduledFor,
      workerId,
      pages: createAssetAutomationScheduledPages({
        database: db,
        occurrenceId: occurrence.executionKey,
        asOfDate: seoulDate(occurrence.scheduledFor),
        processedAt: occurrence.scheduledFor,
        pageSize: definition.pageSize,
      }),
    },
  });
  if (result.status !== "COMPLETE") {
    throw new Error("ASSET_AUTOMATION_DAILY_JOB_FAILED");
  }
}

export const runAssetAutomationDaily = businessTask(
  "asset-automation-daily", {}, assetAutomationDaily,
);
