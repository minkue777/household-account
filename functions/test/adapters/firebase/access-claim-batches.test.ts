import type { Firestore } from "firebase-admin/firestore";
import { describe, expect, it } from "vitest";
import { principalClaimId } from "../../../src/adapters/firebase/access/firebaseAccessPersistence";
import { FirebaseHouseholdPurgeUnitOfWork, purgeHash } from "../../../src/adapters/firebase/access/firebaseHouseholdPurgeUnitOfWork";
import { FirebaseMemberLifecycleUnitOfWork } from "../../../src/adapters/firebase/access/firebaseMemberLifecycleUnitOfWork";
import { createFirebaseHouseholdPurgeRuntime } from "../../../src/bootstrap/operations/householdPurgeRuntime";
import { InMemoryFirestore, documentReadPaths } from "../../support/in-memory-firestore";

function fixture() {
  const memory = new InMemoryFirestore();
  const transaction = memory.runTransaction.bind(memory);
  const batches: string[][] = [];
  memory.runTransaction = operation => transaction(async tx => {
    const getAll = tx.getAll.bind(tx);
    tx.getAll = (...refs) => {
      if (!refs.length) throw new Error("empty getAll");
      batches.push(documentReadPaths(refs));
      return getAll(...refs);
    };
    return operation(tx);
  });
  return { memory, db: memory as unknown as Firestore, batches };
}

const claimPath = (ref: string) => `principalMembershipClaims/${ref}`;
const household = "households/h1";

describe("가구 삭제와 구성원 복원 시 소속 확인", () => {
  it("삭제 재개 시 현재 페이지만 묶어 읽고 사라진 문서와 버전·가구 변경을 구분한다", async () => {
    const { memory, db, batches } = fixture();
    const { processId, application } = createFirebaseHouseholdPurgeRuntime(db, {
      householdId: "h1", operatorRef: "admin", idempotencyKey: "purge", pageSize: 4,
    });
    const path = `householdPurgeProcesses/${processId}`;
    memory.seed(household, { lifecycleState: "purging", aggregateVersion: 7 });
    const ids = ["previous", "same", "missing", "changed", "moved"];
    const original = { householdId: "h1", memberId: "m1", aggregateVersion: 1 };
    for (const id of ids) memory.seed(claimPath(id), original);
    const process = {
      processId, householdId: "h1", phase: "claim-finalization", claimPageSize: 4,
      claimFinalizationCheckpoint: "finalization:1", releasedClaimCount: 1, absentClaimCount: 0,
      claimConflicts: [], claimSnapshotEntries: ids.map(claimRef => ({ claimRef, membershipId: "m1" })),
    };
    memory.seed(path, { process });
    const store = new FirebaseHouseholdPurgeUnitOfWork(db, "h1", processId, "admin");
    const { currentClaims } = await store.read();
    expect(batches).toEqual([[household, path], ids.slice(1).map(claimPath)]);
    const version = currentClaims[0].version;
    memory.seed(path, { process: { ...process, claimSnapshotEntries: process.claimSnapshotEntries.map(entry => ({ ...entry, version })) } });
    memory.remove(claimPath("missing"));
    memory.seed(claimPath("changed"), { ...original, aggregateVersion: 2 });
    memory.seed(claimPath("moved"), { ...original, householdId: "h2" });

    const run = () => application.runHouseholdPurgeProcess({ systemRef: "runner", capabilities: ["householdLifecycle:purge"] }, processId);
    expect(await run()).toEqual({ kind: "completed", processId });
    expect(memory.document(path)?.process).toMatchObject({
      phase: "completed", releasedClaimCount: 2, absentClaimCount: 1, claimConflictCount: 2,
    });
    expect(memory.document(household)).toMatchObject({ lifecycleState: "purged", aggregateVersion: 8 });
    expect(memory.document(claimPath("previous"))).toEqual(original);
    expect(memory.document(claimPath("same"))).toBeUndefined();
    expect(memory.document(claimPath("changed"))).toEqual({ ...original, aggregateVersion: 2 });
    expect(memory.document(claimPath("moved"))).toEqual({ ...original, householdId: "h2" });
    for (const id of ["changed", "moved"]) {
      expect(memory.document(`${path}/claimConflicts/${purgeHash(id)}`)).toEqual({ claimRef: id, reason: "CURRENT_CLAIM_CHANGED" });
    }
    expect(await run()).toEqual({ kind: "already-completed", processId });
  });

  it("동일 사용자를 한 번씩 조회하고 누락된 문서 뒤의 다른 가구 소속도 정확히 연결한다", async () => {
    const { memory, db, batches } = fixture();
    const store = new FirebaseMemberLifecycleUnitOfWork(db, {
      householdId: "h1", memberId: "m1", administratorPrincipalRef: "admin", operation: "restore",
      idempotencyKey: "restore", requestedAt: "2026-12-16T00:00:00Z", commandId: "restore",
    });
    memory.seed(household, { lifecycleState: "active" });
    expect((await store.read()).principalClaims).toEqual([]);
    memory.seed(`${household}/memberships/a`, { memberId: "m1" });
    memory.seed(`${household}/memberships/b`, { memberId: "m1", principalUid: "u" });
    memory.seed(`${household}/memberships/c`, { memberId: "m1", principalUid: "u" });
    memory.seed(`${household}/memberships/d`, { memberId: "m2" });
    memory.seed(claimPath(principalClaimId("u")), { householdId: "h2", memberId: "m3" });
    expect((await store.read()).principalClaims).toEqual([{ principalUid: "u", householdId: "h2", memberId: "m3" }]);
    expect(batches.at(-1)).toEqual(["a", "u"].map(uid => claimPath(principalClaimId(uid))));

    memory.seed(household, { lifecycleState: "deleted" });
    memory.clearTransactionReads();
    await expect(store.read()).rejects.toThrow("HOUSEHOLD_NOT_ACTIVE");
    expect(memory.transactionReads().filter(read => read.kind === "query")).toEqual([]);
  });
});
