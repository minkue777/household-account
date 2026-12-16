import type * as firestore from "firebase-admin/firestore";
import { describe, expect, it, vi } from "vitest";
import { FirebaseScheduledJobExecutionRepository, FirebaseScheduledJobMonitorRepository, Sha256ScheduledJobIdentity } from "../../../src/adapters/firebase/operations/firebaseScheduledJobStores";
import * as documents from "../../../src/adapters/firebase/operations/scheduledJobDocuments";
import { createScheduledJobMonitorApplication } from "../../../src/platform/external-operations/application/scheduledJobMonitorApplication";
import type { JobRun } from "../../../src/platform/external-operations/application/ports/in/scheduledJobExecutionInputPort";
import { InMemoryFirestore, documentReadPaths } from "../../support/in-memory-firestore";

const now = "2026-09-16T00:00:05.000Z";
const base = "operations/runtime/";
const oldId = "asset-automation-daily:old";
function fixture() {
  const memory = new InMemoryFirestore();
  memory.seed(`${base}scheduledJobRuns/${oldId}`, {
    occurrenceId: oldId, runId: oldId, jobName: "asset-automation-daily", status: "MISSING",
    scheduledFor: "2026-09-09T15:00:00Z", startGraceDeadlineAt: "2026-09-09T15:30:00Z",
    executionDeadlineAt: "2026-09-09T16:00:00Z", completedTargetReceipts: [],
  });
  const incident = { occurrenceId: oldId, incidentId: "old-alarm", reason: "MISSING",
    state: "OPEN", openedAt: "2026-09-09T16:00:07Z", alertOpenCount: 1, alertResolveCount: 0 } as const;
  memory.seed(`${base}scheduledJobIncidents/${oldId}`, incident);
  const database = memory as unknown as firestore.Firestore;
  const execution = new FirebaseScheduledJobExecutionRepository(database, () => now);
  const monitor = new FirebaseScheduledJobMonitorRepository(database, () => now);
  return { memory, execution, monitor, incident };
}
async function complete(f: ReturnType<typeof fixture>, jobName: string, status: "COMPLETE" | "PARTIAL_FAILURE" = "COMPLETE") {
  const run: JobRun = { runId: `${jobName}:new`, jobName, executionKey: `${jobName}:today`,
    status: "RUNNING", attempt: 1, lease: { token: "owner", ownerId: "owner", attempt: 1, expiresAt: "2026-09-16T00:10:00Z" },
    targets: [], totals: { target: 0, succeeded: 0, skipped: 0, failed: 0 } };
  f.memory.seed(`${base}scheduledJobRuns/${run.runId}`, { occurrenceId: run.runId, jobName,
    scheduledFor: "2026-09-16T00:00:00Z", startGraceDeadlineAt: now, executionDeadlineAt: now, status: "EXPECTED" });
  await f.execution.saveRun(run);
  await f.execution.completeRun({ ...run, status, lease: undefined }, { runId: run.runId, jobName,
    status, totals: run.totals, failures: [], startedAt: now, finishedAt: now }, "owner");
}

describe("scheduled incident recovery", () => {
  it.each([["EXPECTED", "MISSING"], ["RUNNING", "OVERDUE"]] as const)(
    "%s 전환 실패 시 실행·요약·장애를 모두 되돌리고 재시도 커밋 뒤 경고를 한 번만 남긴다", async (before, after) => {
      const f = fixture();
      const runPath = `${base}scheduledJobRuns/${oldId}`;
      const incidentPath = `${base}scheduledJobIncidents/${oldId}`;
      const summaryPath = `${base}scheduledJobStatuses/asset-automation-daily`;
      f.memory.remove(incidentPath);
      f.memory.seed(runPath, {
        ...f.memory.document(runPath), status: before, scheduledFor: "2026-09-15T15:00:00Z",
        startGraceDeadlineAt: "2026-09-15T15:30:00Z", executionDeadlineAt: "2026-09-15T16:00:00Z",
      });
      const log = vi.spyOn(documents, "logIncident").mockImplementation(incident => {
        expect(f.memory.document(incidentPath)).toMatchObject(incident);
        expect(f.memory.document(runPath)?.status).toBe(after);
        expect(f.memory.document(summaryPath)).toMatchObject({ latestRun: { status: after } });
      });
      const app = createScheduledJobMonitorApplication({ repository: f.monitor, incidentIds: new Sha256ScheduledJobIdentity() });
      const request = { monitorOccurrenceId: "monitor:retry", observedAt: now };
      const transaction = f.memory.runTransaction.bind(f.memory);
      f.memory.runTransaction = operation => transaction(async tx => {
        await operation(tx);
        throw new Error("commit rejected");
      });
      try {
        await expect(app.detectMissingOrOverdueRuns(request)).rejects.toThrow("commit rejected");
        expect(f.memory.document(runPath)?.status).toBe(before);
        expect(f.memory.has(incidentPath)).toBe(false);
        expect(f.memory.has(summaryPath)).toBe(false);
        expect(log).not.toHaveBeenCalled();
        f.memory.runTransaction = transaction;
        f.memory.clearTransactionReads();
        const saved = await app.detectMissingOrOverdueRuns(request);
        const incident = await f.monitor.getIncident(oldId);
        expect(incident?.state).toBe("OPEN");
        expect(saved.openedIncidentIds).toEqual([incident?.incidentId]);
        expect(f.memory.transactionReads().map(read => read.path)).toEqual([
          runPath, summaryPath, incidentPath, `${base}scheduledJobStatuses/scheduled-job-monitor`,
        ]);
        expect(await app.detectMissingOrOverdueRuns(request)).toEqual(saved);
        expect(log).toHaveBeenCalledTimes(1);
      } finally {
        log.mockRestore();
      }
    },
  );

  it("스캔 후 성공한 후속 실행의 요약을 재확인하고 과거 장애를 열지 않는다", async () => {
    const f = fixture();
    const runPath = `${base}scheduledJobRuns/${oldId}`;
    f.memory.remove(`${base}scheduledJobIncidents/${oldId}`);
    const missing = (await f.monitor.getRun(oldId))!;
    f.memory.seed(runPath, { ...missing, status: "EXPECTED" });
    await complete(f, "asset-automation-daily");
    expect(await f.monitor.saveTransition(missing, f.incident)).toBe("updated");
    expect((await f.monitor.getRun(oldId))?.status).toBe("MISSING");
    expect(await f.monitor.getIncident(oldId)).toBeUndefined();
    expect(f.memory.document(`${base}scheduledJobStatuses/asset-automation-daily`)).toMatchObject({
      latestSuccessfulRun: { occurrenceId: "asset-automation-daily:new" },
    });
  });

  it.each(["OPEN", "RESOLVED"] as const)("전환 전에 생긴 %s 장애를 덮어쓰지 않는다", async state => {
    const f = fixture();
    const missing = (await f.monitor.getRun(oldId))!;
    const prior = { ...f.incident, state, incidentId: "already-saved" };
    f.memory.seed(`${base}scheduledJobRuns/${oldId}`, { ...missing, status: "EXPECTED" });
    f.memory.seed(`${base}scheduledJobIncidents/${oldId}`, prior);
    expect(await f.monitor.saveTransition(missing, f.incident)).toBe("updated");
    expect(await f.monitor.getIncident(oldId)).toEqual(prior);
  });

  it("48시간 밖 미해결 실행도 감시용 필드만 읽고 임대·재시도 근거를 보존한다", async () => {
    const f = fixture();
    const path = `${base}scheduledJobRuns/${oldId}`;
    f.memory.seed(path, {
      ...f.memory.document(path), status: "OVERDUE", startedAt: now, lastHeartbeatAt: now,
      heartbeatDeadlineAt: now, lease: { token: "lease", ownerId: "owner", expiresAt: now },
      checkpoint: "page-2", completedTargetReceipts: ["done"],
      targets: [{ targetId: "done", status: "SUCCEEDED" }], totals: { target: 1, succeeded: 1, skipped: 0, failed: 0 },
    });
    const reads = vi.spyOn(f.memory, "getAll");
    const entries = await f.monitor.listMonitorEntries();
    expect(entries.map(entry => entry.run)).toEqual([await f.monitor.getRun(oldId)]);
    expect(reads).toHaveBeenCalledTimes(1);
    const [snapshot] = await reads.mock.results[0].value;
    expect(snapshot.data()).not.toHaveProperty("targets");
    expect(snapshot.data()).not.toHaveProperty("totals");
  });

  it("48시간 감시 목록이 단건과 일치하고 지연 전환 후 실행 복원에 필요한 정보도 남긴다", async () => {
    const f = fixture();
    const id = "asset-automation-daily:running";
    f.memory.seed(`${base}scheduledJobRuns/${id}`, {
      occurrenceId: id, runId: id, jobName: "asset-automation-daily", executionKey: "daily",
      scheduledFor: "2026-09-15T21:00:00Z", startGraceDeadlineAt: "2026-09-15T21:05:00Z",
      executionDeadlineAt: "2026-09-15T22:00:00Z", status: "RUNNING", startedAt: "2026-09-15T21:01:00Z",
      lastHeartbeatAt: "2026-09-15T21:02:00Z", heartbeatDeadlineAt: "2026-09-15T21:04:00Z",
      lease: { token: "lease", ownerId: "owner", expiresAt: "2026-09-15T21:06:00Z", attempt: 2 },
      checkpoint: "page-3", lastLeaseAttempt: 2, completedTargetReceipts: ["done"],
      targets: [{ targetId: "done", status: "SUCCEEDED" }], totals: { target: 1, succeeded: 1, skipped: 0, failed: 0 },
    });
    const execution = await f.execution.getRun(id);
    const run = (await f.monitor.listMonitorEntries()).find(entry => entry.run.occurrenceId === id)!.run;
    expect(run).toEqual(await f.monitor.getRun(id));
    const overdue = { ...run, status: "OVERDUE" as const };
    expect(await f.monitor.saveTransition(overdue)).toBe("updated");
    expect(await f.monitor.getRun(id)).toEqual(overdue);
    expect(await f.execution.getRun(id)).toEqual({ ...execution, status: "OVERDUE" });
  });

  it("시작과 완료 모두 해당 실행과 상태 요약을 한 번의 묶음으로 읽는다", async () => {
    const f = fixture();
    const transaction = f.memory.runTransaction.bind(f.memory);
    const batches: string[][] = [];
    f.memory.runTransaction = operation => transaction(async tx => {
      const getAll = tx.getAll.bind(tx);
      tx.getAll = (...refs) => {
        batches.push(documentReadPaths(refs));
        return getAll(...refs);
      };
      return operation(tx);
    });
    await complete(f, "asset-automation-daily");
    const pair = [
      `${base}scheduledJobRuns/asset-automation-daily:new`,
      `${base}scheduledJobStatuses/asset-automation-daily`,
    ];
    expect(batches).toEqual([pair, pair]);
    expect((await f.execution.getResult("asset-automation-daily:new"))?.status).toBe("COMPLETE");
  });

  it("[JOB-ERR-002] next successful run closes a six-day-old alarm in the completion transaction without rewriting its failed run", async () => {
    const f = fixture();
    await complete(f, "asset-automation-daily");
    expect(f.memory.document(`${base}scheduledJobIncidents/${oldId}`)).toMatchObject({
      state: "RESOLVED", resolvedAt: now, alertResolveCount: 1, recoveryOccurrenceId: "asset-automation-daily:new",
    });
    expect(f.memory.document(`${base}scheduledJobRuns/${oldId}`)?.status).toBe("MISSING");
    // A delayed monitor must not resurrect an already resolved incident.
    f.memory.clearTransactionReads();
    expect(await f.monitor.saveTransition((await f.monitor.getRun(oldId))!, f.incident)).toBe("stale");
    expect(f.memory.transactionReads().map(read => read.path)).toEqual([
      `${base}scheduledJobRuns/${oldId}`, `${base}scheduledJobStatuses/asset-automation-daily`, `${base}scheduledJobIncidents/${oldId}`,
    ]);
    expect((await f.monitor.getIncident(oldId))?.state).toBe("RESOLVED");
    expect((await f.monitor.getIncident(oldId))?.alertResolveCount).toBe(1);
  });
  it.each([['other-job', 'COMPLETE'], ['asset-automation-daily', 'PARTIAL_FAILURE']] as const)("%s / %s does not claim recovery", async (job, status) => {
    const f = fixture(); await complete(f, job, status);
    expect((await f.monitor.getIncident(oldId))?.state).toBe("OPEN");
  });
  it("[JOB-ERR-002] monitor revisits alarms outside its 48-hour window and reconciles a pre-existing later success", async () => {
    const f = fixture();
    f.memory.seed(`${base}scheduledJobRuns/asset-automation-daily:latest`, { occurrenceId: "asset-automation-daily:latest",
      jobName: "asset-automation-daily", status: "COMPLETE", scheduledFor: "2026-09-16T00:00:00Z",
      startGraceDeadlineAt: now, executionDeadlineAt: now, completedTargetReceipts: [] });
    const secondId = "another-job:old";
    f.memory.seed(`${base}scheduledJobIncidents/${secondId}`, { ...f.incident, incidentId: "second", occurrenceId: secondId });
    f.memory.seed(`${base}scheduledJobRuns/${secondId}`, {
      ...f.memory.document(`${base}scheduledJobRuns/${oldId}`), occurrenceId: secondId, jobName: "another-job",
    });
    const olderRuns = vi.spyOn(f.memory, "getAll");
    const app = createScheduledJobMonitorApplication({ repository: f.monitor, incidentIds: new Sha256ScheduledJobIdentity() });
    const result = await app.detectMissingOrOverdueRuns({ monitorOccurrenceId: "monitor:new", observedAt: now });
    expect(result.inspectedOccurrenceIds).toEqual(expect.arrayContaining([oldId, secondId]));
    expect(olderRuns.mock.calls.map(call => documentReadPaths(call).sort())).toEqual([
      [`${base}scheduledJobMonitorReceipts/monitor:new`],
      [`${base}scheduledJobRuns/${oldId}`, `${base}scheduledJobRuns/${secondId}`].sort(),
    ]);
    expect(f.memory.transactionReads().map(read => read.path)).toEqual([
      `${base}scheduledJobIncidents/${oldId}`, `${base}scheduledJobStatuses/scheduled-job-monitor`,
    ]);
    expect((await f.monitor.getIncident(secondId))?.state).toBe("OPEN");
    expect(result.resolvedIncidentIds).toEqual(["old-alarm"]);
    expect((await f.monitor.getIncident(oldId))?.state).toBe("RESOLVED");
    expect((await app.detectMissingOrOverdueRuns({ monitorOccurrenceId: "monitor:again", observedAt: now })).resolvedIncidentIds).toEqual([]);
  });
});
