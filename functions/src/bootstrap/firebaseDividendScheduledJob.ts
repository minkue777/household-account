import { businessTask } from "./firebaseBusinessTasks";

import { db } from "../config";
import { createDividendScheduledPages } from "../operations/scheduling/dividendScheduledPages";
import { scheduledJobDefinition } from "../operations/scheduling/scheduledJobDefinitions";
import { seoulDate } from "../operations/scheduling/businessSchedule";
import { occurrenceFor } from "../operations/scheduling/scheduledOccurrence";
import { runTrackedScheduledJob } from "../operations/scheduling/trackedScheduledJob";

const definition = scheduledJobDefinition("dividend-hourly");

function oneYearBefore(value: string): string {
  const [year, month, day] = value.split("-").map(Number);
  const targetYear = year - 1;
  const lastDay = new Date(Date.UTC(targetYear, month, 0)).getUTCDate();
  return `${String(targetYear).padStart(4, "0")}-${String(month).padStart(
    2,
    "0",
  )}-${String(Math.min(day, lastDay)).padStart(2, "0")}`;
}

export async function dividendHourly(scheduledFor: string, workerId: string) {
  const occurrence = occurrenceFor("dividend-hourly", scheduledFor);
  const asOfDate = seoulDate(occurrence.scheduledFor);
  const result = await runTrackedScheduledJob({
    database: db,
    request: {
      jobName: occurrence.jobName,
      scheduledFor: occurrence.scheduledFor,
      workerId,
      pages: createDividendScheduledPages({
        database: db,
        executionKey: occurrence.executionKey,
        asOfDate,
        periodFrom: oneYearBefore(asOfDate),
        periodTo: asOfDate,
        observedAt: occurrence.scheduledFor,
        pageSize: definition.pageSize,
      }),
    },
  });
  if (result.status !== "COMPLETE") {
    throw new Error("DIVIDEND_HOURLY_JOB_FAILED");
  }
}

export const runDividendHourly = businessTask(
  "dividend-hourly", { memory: "1GiB" }, dividendHourly,
);
