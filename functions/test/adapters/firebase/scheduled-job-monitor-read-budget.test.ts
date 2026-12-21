import type * as firestore from "firebase-admin/firestore";
import { expect, it, vi } from "vitest";
import { runScheduledJobMonitor } from "../../../src/operations/scheduling/scheduledJobMonitorRuntime";
import { InMemoryFirestore } from "../../support/in-memory-firestore";

it("매시간 정상 실행과 열린 장애를 목록에서 확인하고 누락된 일정만 생성한다", async () => {
  const memory = new InMemoryFirestore();
  const database = memory as unknown as firestore.Firestore;
  const base = "operations/runtime/scheduledJobRuns/";
  const scheduledFor = "2026-12-15T07:00:00.000Z";
  // 같은 48시간 범위에서 이미 완료된 실행을 다음 점검이 다시 읽지 않게 한다.
  const initial = await runScheduledJobMonitor({ database, scheduledFor, observedAt: scheduledFor });
  const ids = initial.inspectedOccurrenceIds;
  expect(ids.length).toBeGreaterThan(10);
  for (const id of ids) {
    memory.seed(base + id, { ...memory.document(base + id), status: "COMPLETE" });
    memory.remove("operations/runtime/scheduledJobIncidents/" + id);
  }
  const reads = vi.spyOn(memory, "document");
  memory.clearTransactionReads();
  const later = "2026-12-15T08:00:00.000Z";
  const recoverMissing = vi.fn(async () => {});
  const result = await runScheduledJobMonitor({ database, scheduledFor: later, observedAt: later, recoverMissing });
  expect(result.inspectedOccurrenceIds).toEqual(ids);
  expect(result.transitions).toEqual([]);
  expect(result.openedIncidentIds).toEqual([]);
  expect(recoverMissing).not.toHaveBeenCalled();
  expect(reads.mock.calls.filter(([path]) => /scheduledJob(Runs|Incidents)\//.test(path))).toEqual([]);
  expect(memory.transactionReads().filter(target => target.path.startsWith(base))).toEqual([]);

  const replay = await runScheduledJobMonitor({ database, scheduledFor: later, observedAt: later });
  expect(replay.inspectedOccurrenceIds).toEqual(ids);
});
