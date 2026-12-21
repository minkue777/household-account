import type { Firestore } from "firebase-admin/firestore";
import { expect, it, vi } from "vitest";
import * as documents from "../../../src/adapters/firebase/operations/scheduledJobDocuments";
import { runScheduledJobMonitor } from "../../../src/operations/scheduling/scheduledJobMonitorRuntime";
import { occurrenceFor, type ScheduledOccurrence } from "../../../src/operations/scheduling/scheduledOccurrence";
import { InMemoryFirestore } from "../../support/in-memory-firestore";

const midnight = "2026-12-15T15:00:00.000Z"; // 서울 12월 16일 00:00
const one = "2026-12-15T16:00:00.000Z";
const six = "2026-12-15T21:00:00.000Z";

function fixture() {
  const memory = new InMemoryFirestore();
  const database = memory as unknown as Firestore;
  const alerts = vi.spyOn(documents, "logIncident").mockImplementation(() => undefined);
  const run = (scheduledFor: string, recoverMissing: (item: ScheduledOccurrence) => Promise<void>) =>
    runScheduledJobMonitor({ database, scheduledFor, observedAt: scheduledFor, recoverMissing });
  const change = (item: ScheduledOccurrence, status: string) => {
    const record = memory.documentsInGroup("scheduledJobRuns")
      .find(({ value }) => value.jobName === item.jobName && value.scheduledFor === item.scheduledFor)!;
    memory.seed(record.path, { ...record.value, status });
  };
  return { memory, alerts, run, change };
}

it("서울 자정 이후 오늘의 미시작 회차만 전달하고 이전 마감·유예 중인 회차를 건드리지 않는다", async () => {
  const { run } = fixture();
  const recover = vi.fn(async (_item: ScheduledOccurrence) => {});
  await run(midnight, recover);
  expect(recover).not.toHaveBeenCalled();
  await run(one, recover);
  expect(recover.mock.calls.map(([item]) => item)).toEqual(expect.arrayContaining([
    occurrenceFor("recurring-daily", midnight),
    occurrenceFor("asset-automation-daily", midnight),
    occurrenceFor("billing-cost-refresh", midnight),
  ]));
  expect(recover).toHaveBeenCalledTimes(3);
  await run(one, recover);
  expect(recover).toHaveBeenCalledTimes(3);
});

it("실행 중이거나 연체된 업무는 재전달하지 않고 새 비용 회차가 시작되면 직전 비용 회차를 건너뛴다", async () => {
  const { run, change } = fixture();
  const recover = vi.fn(async (_item: ScheduledOccurrence) => {});
  await run(midnight, recover);
  change(occurrenceFor("recurring-daily", midnight), "RUNNING");
  change(occurrenceFor("asset-automation-daily", midnight), "COMPLETE");
  const report = await run(six, recover);
  expect(report.transitions.some(transition => transition.to === "OVERDUE")).toBe(true);
  expect(recover).not.toHaveBeenCalled();
  await run("2026-12-15T22:00:00.000Z", recover);
  expect(recover.mock.calls.map(([item]) => item)).toEqual(expect.arrayContaining([
    occurrenceFor("billing-cost-refresh", six),
    occurrenceFor("instrument-catalog-daily", six),
  ]));
  expect(recover).toHaveBeenCalledTimes(2);
});

it("한 건의 전달 실패에도 다른 업무와 경보를 유지하고 재시도할 때 여전히 미시작인 건만 전달한다", async () => {
  const { memory, alerts, run, change } = fixture();
  const failed = occurrenceFor("asset-automation-daily", midnight);
  const first = vi.fn(async (item: ScheduledOccurrence) => {
    if (item.jobName === failed.jobName) throw new Error("queue unavailable");
    change(item, "COMPLETE");
  });
  await expect(run(one, first)).rejects.toThrow("MISSING_JOB_DISPATCH_FAILED");
  expect(first).toHaveBeenCalledTimes(3);
  expect(memory.documentsInGroup("scheduledJobMonitorReceipts")).toHaveLength(0);
  const alarms = alerts.mock.calls.filter(([incident]) => incident.state === "OPEN").length;
  expect(alarms).toBeGreaterThanOrEqual(3);
  const again = vi.fn(async (_item: ScheduledOccurrence) => {});
  await run(one, again);
  expect(again.mock.calls).toEqual([[failed]]);
  expect(alerts.mock.calls.filter(([incident]) => incident.state === "OPEN")).toHaveLength(alarms);
  expect(memory.documentsInGroup("scheduledJobMonitorReceipts")).toHaveLength(1);
});
