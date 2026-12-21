import { deleteApp, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import type { Request } from "firebase-functions/v2/tasks";
import { describe, expect, it, vi } from "vitest";

const projectId = "demo-business-dispatch";
const midnight = "2026-12-15T15:00:00.000Z";
const one = "2026-12-15T16:00:00.000Z";
type Task = Request<{ scheduledFor: string }>;

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("통합 업무 예약", () => {
  it("자정에 정기 지출만 실행되어도 감시가 자산 자동화를 복구하고 지연 도착한 원래 요청과 중복되지 않는다", async () => {
    const host = process.env.FIRESTORE_EMULATOR_HOST;
    if (!host || !/^(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(host)) throw new Error("LOCAL_EMULATOR_REQUIRED");
    const reset = await fetch(`http://${host}/emulator/v1/projects/${projectId}/databases/(default)/documents`, { method: "DELETE" });
    if (!reset.ok) throw new Error("EMULATOR_RESET_FAILED");
    const app = initializeApp({ projectId }, projectId);
    const db = getFirestore(app);
    const tasks: Task[] = [];
    vi.doMock("../../../src/config", () => ({ db, REGION: "asia-northeast3" }));
    vi.doMock("firebase-admin/functions", () => ({
      getFunctions: () => ({
        taskQueue: (path: string) => ({
          async enqueue(data: Task["data"], options: { id: string; scheduleTime: Date }) {
            tasks.push({ data, id: options.id, queueName: path.split("/").at(-1)!,
              scheduledTime: options.scheduleTime.toISOString(), retryCount: 0, executionCount: 0 });
          },
        }),
      }),
    }));
    try {
      const { dispatchBusinessSchedule } = await import("../../../src/bootstrap/firebaseBusinessTasks");
      const { runRecurringDaily, scheduledJobMonitor } = await import("../../../src/bootstrap/firebaseScheduledJobs");
      const { runAssetAutomationDaily } = await import("../../../src/bootstrap/firebaseAssetAutomationScheduledJob");
      const house = db.doc("households/example");
      await house.set({ householdId: "example", lifecycleState: "active" });
      await house.collection("recurringPlans").doc("phone").set({
        householdId: "example", planId: "phone", creatorMemberId: "member", merchant: "통신비",
        categoryId: "fixed", amountInWon: 28000, dayOfMonth: 16, active: true, firstApplicableMonth: "2026-12",
      });
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(midnight));
      await dispatchBusinessSchedule.run({ scheduleTime: midnight });
      const original = tasks.splice(0);
      expect(original.map(item => item.queueName).sort()).toEqual(["runAssetAutomationDaily", "runBillingCostRefresh", "runRecurringDaily"]);
      const recurring = original.find(item => item.queueName === "runRecurringDaily")!;
      const delayed = original.find(item => item.queueName === "runAssetAutomationDaily")!;
      await runRecurringDaily.run(recurring);
      await runRecurringDaily.run({ ...recurring, retryCount: 1 });
      const rows = await house.collection("ledgerTransactions").get();
      expect(rows.size).toBe(1);
      expect(rows.docs[0].data()).toMatchObject({ amountInWon: 28000, accountingDate: "2026-12-16" });

      vi.setSystemTime(new Date(one));
      await scheduledJobMonitor.run({ scheduleTime: one });
      expect(tasks.map(item => item.queueName).sort()).toEqual(["runAssetAutomationDaily", "runBillingCostRefresh"]);
      const recovery = tasks.find(item => item.queueName === delayed.queueName)!;
      expect(recovery.id).not.toEqual(delayed.id);
      expect(recovery.data).toEqual({ scheduledFor: midnight });
      const operations = db.doc("operations/runtime");
      const runs = await operations.collection("scheduledJobRuns").where("scheduledFor", "==", midnight).get();
      const asset = runs.docs.find(doc => doc.get("jobName") === "asset-automation-daily")!;
      const alarm = operations.collection("scheduledJobIncidents").doc(asset.id);
      expect(asset.get("status")).toBe("MISSING");
      expect((await alarm.get()).get("state")).toBe("OPEN");
      await runAssetAutomationDaily.run(recovery);
      const receipt = operations.collection("scheduledJobResults").doc(asset.id);
      const completed = await receipt.get();
      expect(completed.get("status")).toBe("COMPLETE");
      expect((await alarm.get()).get("state")).toBe("RESOLVED");
      await runAssetAutomationDaily.run(delayed);
      expect((await receipt.get()).updateTime).toEqual(completed.updateTime);
      expect((await asset.ref.get()).data()).toMatchObject({ status: "COMPLETE", lastLeaseAttempt: 1 });
      expect((await operations.collection("scheduledJobResults").get()).size).toBe(2);
    } finally {
      vi.useRealTimers();
      vi.doUnmock("firebase-admin/functions");
      vi.doUnmock("../../../src/config");
      await deleteApp(app);
    }
  }, 30_000);
});
