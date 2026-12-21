import type { TaskOptions } from "firebase-admin/functions";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  businessTask, dispatchBusinessSchedule, enqueueBusinessJob, prepareAssetClosing,
} from "../../src/bootstrap/firebaseBusinessTasks";
import { occurrenceFor } from "../../src/operations/scheduling/scheduledOccurrence";

const { enqueue } = vi.hoisted(() => ({
  enqueue: vi.fn(async (_path: string, _data: { scheduledFor: string }, _options: TaskOptions) => {}),
}));
vi.mock("../../src/config", () => ({ REGION: "asia-northeast3" }));
vi.mock("firebase-admin/functions", () => ({
  getFunctions: () => ({
    taskQueue: (path: string) => ({
      enqueue: (data: { scheduledFor: string }, options: TaskOptions) => enqueue(path, data, options),
    }),
  }),
}));

const midnight = "2026-12-21T15:00:00.000Z";
const closing = "2026-12-21T14:55:00.000Z";
function requestFor(index: number) {
  const [path, data, options] = enqueue.mock.calls[index];
  return {
    id: options.id!, queueName: path.split("/").at(-1)!, data,
    scheduledTime: "retry-eta", retryCount: 1, executionCount: 1,
  };
}

describe("업무 대기열 전달과 실행", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(midnight));
    enqueue.mockReset();
  });
  afterEach(() => { vi.useRealTimers(); });

  it("자정의 일부 큐 전송이 실패해도 모두 시도하고, 재전송 중 이미 등록된 작업은 성공으로 처리한다", async () => {
    const seen = new Set<string>();
    enqueue.mockImplementation(async (path, _, { id }) => {
      if (path.endsWith("runRecurringDaily") && seen.size === 2) {
        seen.add("outage");
        throw new Error("unavailable");
      }
      if (seen.has(id!)) throw Object.assign(new Error(), { code: "functions/task-already-exists" });
      seen.add(id!);
    });
    await expect(dispatchBusinessSchedule.run({ scheduleTime: midnight })).rejects.toThrow("BUSINESS_DISPATCH_FAILED");
    await dispatchBusinessSchedule.run({ scheduleTime: midnight });
    expect(enqueue).toHaveBeenCalledTimes(6);
    expect(enqueue.mock.calls.slice(0, 3)).toEqual(enqueue.mock.calls.slice(3));
    expect(enqueue.mock.calls.slice(0, 3).map(([path, , options]) => [path, options.dispatchDeadlineSeconds])).toEqual([
      ["locations/asia-northeast3/functions/runAssetAutomationDaily", 510],
      ["locations/asia-northeast3/functions/runBillingCostRefresh", 150],
      ["locations/asia-northeast3/functions/runRecurringDaily", 510],
    ]);
    expect(seen.size).toBe(4);
  });

  it("23시 사전 예약과 정시 요청은 23:55의 같은 작업이고 다음날 새로 시작하지 않는다", async () => {
    vi.setSystemTime(new Date("2026-12-21T14:00:02Z"));
    await prepareAssetClosing("2026-12-21T13:00:00Z");
    expect(enqueue).not.toHaveBeenCalled();
    await prepareAssetClosing("2026-12-21T14:00:00Z");
    expect(enqueue.mock.calls[0][2].scheduleTime).toEqual(new Date(closing));
    const run = vi.fn(async () => {});
    const task = businessTask("asset-valuation-daily", {}, run);
    await expect(task.run(requestFor(0))).rejects.toThrow("EARLY_BUSINESS_TASK");
    vi.setSystemTime(new Date(closing));
    await dispatchBusinessSchedule.run({ scheduleTime: closing });
    expect(enqueue.mock.calls[1]).toEqual(enqueue.mock.calls[0]);
    await task.run(requestFor(0));
    vi.setSystemTime(new Date(midnight));
    await task.run(requestFor(0));
    expect(run).toHaveBeenCalledExactlyOnceWith(closing, expect.any(String));
  });

  it("미시작 복구는 소진된 작업 ID만 피하고, 시각·큐·ID가 달라진 호출을 거절한다", async () => {
    const job = occurrenceFor("recurring-daily", midnight);
    await enqueueBusinessJob(job);
    await enqueueBusinessJob(job, true);
    await enqueueBusinessJob(job, true);
    expect(requestFor(1).id).not.toBe(requestFor(0).id);
    expect(requestFor(2)).toEqual(requestFor(1));
    const run = vi.fn(async () => {});
    const task = businessTask("recurring-daily", {}, run);
    const req = requestFor(1);
    for (const bad of [{ id: "different" }, { queueName: "runBillingCostRefresh" }, { data: { scheduledFor: closing } }]) {
      await expect(task.run({ ...req, ...bad })).rejects.toThrow("INVALID_BUSINESS_TASK");
    }
    await task.run(req);
    expect(run).toHaveBeenCalledExactlyOnceWith(midnight, expect.any(String));
  });

  it("6시간 전의 비용 집계가 새 회차를 덮지 않으며 정상 회차의 오류는 큐에 반환한다", async () => {
    await enqueueBusinessJob(occurrenceFor("billing-cost-refresh", midnight));
    const run = vi.fn(async () => { throw new Error("provider failed"); });
    const task = businessTask("billing-cost-refresh", {}, run);
    await expect(task.run(requestFor(0))).rejects.toThrow("provider failed");
    vi.setSystemTime(new Date("2026-12-21T21:00:00Z"));
    await task.run(requestFor(0));
    expect(run).toHaveBeenCalledTimes(1);
  });
});
