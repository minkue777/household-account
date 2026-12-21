import { businessTask } from "./firebaseBusinessTasks";

import { db } from "../config";
import { createAssetValuationScheduledPages } from "../operations/scheduling/assetValuationScheduledPages";
import { seoulDate } from "../operations/scheduling/businessSchedule";
import { occurrenceFor } from "../operations/scheduling/scheduledOccurrence";
import { runTrackedScheduledJob } from "../operations/scheduling/trackedScheduledJob";

export async function assetValuationDaily(scheduledFor: string, workerId: string) {
  const occurrence = occurrenceFor("asset-valuation-daily", scheduledFor);
  const result = await runTrackedScheduledJob({
    database: db,
    request: {
      jobName: occurrence.jobName,
      scheduledFor: occurrence.scheduledFor,
      workerId,
      pages: createAssetValuationScheduledPages({
        database: db,
        executionKey: occurrence.executionKey,
        scheduledFor: occurrence.scheduledFor,
        asOfDate: seoulDate(occurrence.scheduledFor),
      }),
    },
  });
  if (result.status !== "COMPLETE") {
    throw new Error("ASSET_VALUATION_DAILY_JOB_FAILED");
  }
}

export const runAssetValuationDaily = businessTask(
  "asset-valuation-daily", { memory: "1GiB", secrets: ["FUND_NAV_RELAY"] }, assetValuationDaily,
);
