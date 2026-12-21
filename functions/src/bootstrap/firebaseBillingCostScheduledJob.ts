import { logger } from "firebase-functions";
import { businessTask } from "./firebaseBusinessTasks";

import { FirebaseBillingCostSummaryStore } from "../adapters/firebase/admin/firebaseBillingCostSummaryStore";
import { createGoogleCloudBillingCostReader } from "../adapters/google-cloud/admin/googleCloudBillingCostReader";
import { db } from "../config";
import { createBillingCostScheduledPages } from "../operations/scheduling/billingCostScheduledPages";
import { occurrenceFor } from "../operations/scheduling/scheduledOccurrence";
import { runTrackedScheduledJob } from "../operations/scheduling/trackedScheduledJob";

export async function billingCostRefresh(scheduledFor: string, workerId: string) {
  const occurrence = occurrenceFor("billing-cost-refresh", scheduledFor);
  const configuration = createGoogleCloudBillingCostReader();
  const result = await runTrackedScheduledJob({
    database: db,
    request: {
      jobName: occurrence.jobName,
      scheduledFor: occurrence.scheduledFor,
      workerId,
      pages: createBillingCostScheduledPages({
        projectId: configuration?.projectId,
        calculatedAt: occurrence.scheduledFor,
        source: configuration?.reader,
        store: new FirebaseBillingCostSummaryStore(db),
        onFailure(error) {
          logger.error("billing-cost-refresh-failed", {
            eventType: "BILLING_COST_REFRESH_FAILED",
            code: error instanceof Error ? error.message : "UNKNOWN",
            scheduledFor: occurrence.scheduledFor,
          });
        },
      }),
    },
  });
  if (result.status !== "COMPLETE") {
    throw new Error("BILLING_COST_REFRESH_JOB_FAILED");
  }
}

export const runBillingCostRefresh = businessTask(
  "billing-cost-refresh", { memory: "256MiB" }, billingCostRefresh,
);
