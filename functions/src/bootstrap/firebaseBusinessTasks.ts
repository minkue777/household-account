import { createHash } from "node:crypto";
import { getFunctions } from "firebase-admin/functions";
import { logger } from "firebase-functions";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { onTaskDispatched, type TaskQueueOptions } from "firebase-functions/v2/tasks";
import { REGION } from "../config";
import { businessCron, dueBusinessOccurrences, seoulDate } from "../operations/scheduling/businessSchedule";
import { scheduledFunctionTimeoutSeconds, scheduledJobDefinition, type ScheduledJobName } from "../operations/scheduling/scheduledJobDefinitions";
import type { ScheduledOccurrence } from "../operations/scheduling/scheduledOccurrence";

type BusinessJob = Exclude<ScheduledJobName, "scheduled-job-monitor">;
const queues: Record<BusinessJob, string> = {
  "recurring-daily": "runRecurringDaily",
  "asset-automation-daily": "runAssetAutomationDaily",
  "instrument-catalog-daily": "runInstrumentCatalogDaily",
  "dividend-hourly": "runDividendHourly",
  "asset-valuation-daily": "runAssetValuationDaily",
  "billing-cost-refresh": "runBillingCostRefresh",
};

// 완료·소진된 작업도 큐에 ID가 남습니다. 미시작으로 확인된 회차만 별도 ID로 한 번 더 보냅니다.
// 두 경로 모두 실제 업무의 실행 키와 완료 기록은 같습니다.
function taskId(occurrence: ScheduledOccurrence, recovery: boolean): string {
  return createHash("sha256").update(occurrence.executionKey + (recovery ? ":recovery" : "")).digest("hex");
}

export async function enqueueBusinessJob(occurrence: ScheduledOccurrence, recovery = false) {
  const { jobName, scheduledFor } = occurrence;
  if (jobName === "scheduled-job-monitor") throw new Error("NOT_A_BUSINESS_JOB");
  const queue = getFunctions().taskQueue(`locations/${REGION}/functions/${queues[jobName]}`);
  try {
    await queue.enqueue({ scheduledFor }, {
      id: taskId(occurrence, recovery),
      scheduleTime: new Date(scheduledFor),
      dispatchDeadlineSeconds: scheduledFunctionTimeoutSeconds(scheduledJobDefinition(jobName)),
    });
  } catch (error) {
    if ((error as { code?: string })?.code === "functions/task-already-exists") return;
    logger.error("business-enqueue-failed", { jobName, scheduledFor, recovery });
    throw new Error("BUSINESS_ENQUEUE_FAILED");
  }
}

export const dispatchBusinessSchedule = onSchedule({
  schedule: businessCron, timeZone: "Asia/Seoul", region: REGION,
  timeoutSeconds: 60, retryCount: 2, minBackoffSeconds: 30, maxBackoffSeconds: 60,
}, async ({ scheduleTime }) => {
  const due = dueBusinessOccurrences(scheduleTime);
  const results = await Promise.allSettled(due.map(job => enqueueBusinessJob(job)));
  if (results.some(result => result.status === "rejected")) throw new Error("BUSINESS_DISPATCH_FAILED");
});

// 23시 감시 때 같은 ID로 23:55 실행을 미리 예약합니다. 두 경로 중 하나만 성공해도 됩니다.
export async function prepareAssetClosing(scheduleTime: string) {
  const closing = new Date(Date.parse(scheduleTime) + 55 * 60_000);
  if (closing.getTime() <= Date.now()) return;
  const due = dueBusinessOccurrences(closing.toISOString()).find(job => job.jobName === "asset-valuation-daily");
  if (due) await enqueueBusinessJob(due);
}

export function businessTask(
  jobName: BusinessJob,
  options: Pick<TaskQueueOptions, "memory" | "secrets">,
  run: (scheduledFor: string, workerId: string) => Promise<void>,
) {
  return onTaskDispatched<{ scheduledFor: string }>({
    // 기본 비공개 큐를 사용합니다. 배포할 때 큐에 직접 부여한 호출 권한을 덮지 않습니다.
    ...options, region: REGION,
    timeoutSeconds: scheduledFunctionTimeoutSeconds(scheduledJobDefinition(jobName)),
    rateLimits: { maxConcurrentDispatches: 1 },
    retryConfig: { maxAttempts: jobName === "billing-cost-refresh" ? 1 : 3, minBackoffSeconds: 60, maxBackoffSeconds: 300 },
  }, async request => {
    const scheduledFor = request.data?.scheduledFor;
    const job = typeof scheduledFor === "string" && dueBusinessOccurrences(scheduledFor)
      .find(item => item.jobName === jobName && item.scheduledFor === scheduledFor);
    if (!job || request.queueName !== queues[jobName] ||
        (request.id !== taskId(job, false) && request.id !== taskId(job, true))) {
      throw new Error("INVALID_BUSINESS_TASK");
    }
    const now = new Date();
    const age = now.getTime() - Date.parse(scheduledFor);
    if (age < 0) throw new Error("EARLY_BUSINESS_TASK");
    // 전날 마감을 오늘 시세로 새로 시작하거나 이전 집계가 최신 비용을 덮지 않도록 합니다.
    if (seoulDate(scheduledFor) !== seoulDate(now.toISOString()) ||
        (jobName === "billing-cost-refresh" && age >= 6 * 60 * 60_000)) {
      logger.warn("expired-business-task", { jobName, scheduledFor });
      return;
    }
    await run(scheduledFor, `${request.queueName}:${request.id}:${request.retryCount}`);
  });
}
