import { deleteApp, initializeApp, type App } from "firebase-admin/app";
import { FieldValue, getFirestore, type Firestore } from "firebase-admin/firestore";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FirebaseTransactionalOutbox } from "../../../src/adapters/firebase/outbox/firebaseTransactionalOutbox";
import { privacyFirestore } from "../../../src/adapters/firebase/privacy/householdPrivacy";
import { createRecurringScheduledPages, settleRecurringOnDeviceVisit } from "../../../src/operations/scheduling/recurringScheduledPages";

const projectId = "demo-recurring-device-visit";
const selected = "households/selected";
const legacy = "recurring_expenses/phone";
const now = new Date("2026-03-30T15:00:00.000Z"); // 서울 3월 31일 자정
const plan = {
  householdId: "selected", creatorMemberId: "original", merchant: "통신비", amount: 28000,
  dayOfMonth: 31, firstApplicableMonth: "2026-01", category: "fixed", memo: "회선", isActive: true,
};

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("[REC-003] 보호 가구 접속 시 정기 지출 정산", () => {
  let app: App;
  let raw: Firestore;
  let db: Firestore;
  beforeAll(() => {
    app = initializeApp({ projectId }, projectId);
    raw = getFirestore(app);
  });
  afterAll(() => deleteApp(app));
  afterEach(() => vi.restoreAllMocks());
  beforeEach(async () => {
    const cleared = await fetch(
      `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${projectId}/databases/(default)/documents`,
      { method: "DELETE" },
    );
    if (!cleared.ok) throw new Error("EMULATOR_RESET_FAILED");
    db = privacyFirestore(raw, { wrap: async () => "fixture", unwrap: async () => Buffer.alloc(32, 1) });
    await raw.doc("operations/devicePrivacyPilot").set({ version: 1, householdId: "selected" });
    await raw.doc(selected).set({ lifecycleState: "active", devicePilot: true, encryptionVersion: 1, encryptedHouseholdKey: "fixture" });
    await db.doc(legacy).set(plan);
  });

  function midnight() {
    return createRecurringScheduledPages({
      database: db, asOfDate: "2026-03-31", processedAt: now.toISOString(), pageSize: 100,
    }).nextPage(undefined);
  }

  it("선정한 가구만 첫 적용월부터 월말 보정하고 당일이 되기 전에는 미리 쓰지 않는다", async () => {
    await raw.doc("households/other").set({ lifecycleState: "active", devicePilot: true, encryptionVersion: 1, encryptedHouseholdKey: "fixture" });
    await db.doc("recurring_expenses/other").set({ ...plan, householdId: "other" });
    await db.doc("households/other/recurringPlans/other").set({ ...plan, householdId: "other", planId: "other" });
    await db.doc("recurring_expenses/disabled").set({ ...plan, isActive: false });
    await db.doc("recurring_expenses/later").set({ ...plan, firstApplicableMonth: "2026-04" });
    expect(await settleRecurringOnDeviceVisit(db, "other", now)).toBe(0);
    expect(await settleRecurringOnDeviceVisit(db, "selected", new Date(now.getTime() - 1))).toBe(2);
    expect(await settleRecurringOnDeviceVisit(db, "selected", now)).toBe(1);
    expect(await settleRecurringOnDeviceVisit(db, "selected", now)).toBe(0);
    const rows = await db.collection(`${selected}/ledgerTransactions`).orderBy("accountingDate").get();
    expect(rows.docs.map(row => row.get("accountingDate"))).toEqual(["2026-01-31", "2026-02-28", "2026-03-31"]);
    for (const row of rows.docs) {
      expect(row.data()).toMatchObject({ creatorMemberId: "original", merchant: "통신비", amountInWon: 28000, memo: "회선" });
      const stored = (await raw.doc(row.ref.path).get()).data()!;
      expect(stored).not.toHaveProperty("amountInWon");
      expect(stored.privateFieldsV1.amountInWon).toEqual(expect.any(String));
    }
    expect((await db.doc(legacy).get()).get("processedThroughMonth")).toBe("2026-03");
    expect((await db.collection("households/other/ledgerTransactions").get()).empty).toBe(true);
    await midnight();
    expect((await db.collection("households/other/ledgerTransactions").get()).size).toBe(3);
  });

  it("이미 처리했거나 아직 납부일이 아닌 계획은 접속 시 가구 키를 열지 않는다", async () => {
    expect(await settleRecurringOnDeviceVisit(db, "selected", now)).toBe(3);
    await db.doc("recurring_expenses/later").set({ ...plan, firstApplicableMonth: "2026-05" });
    await db.doc("recurring_expenses/inactive").set({ ...plan, isActive: false });
    await db.doc("recurring_expenses/deleted").set(plan);
    await db.doc(selected + "/recurringPlans/deleted").set({ lifecycleState: "deleted" });
    const unwrap = vi.fn(async () => Buffer.alloc(32, 1));
    const cold = privacyFirestore(raw, { wrap: async () => "fixture", unwrap });
    expect(await settleRecurringOnDeviceVisit(cold, "selected", new Date("2026-04-29T00:00:00Z"))).toBe(0);
    expect(unwrap).not.toHaveBeenCalled();
    await raw.doc(legacy).update({ "privateFieldsV1.amount": "invalid" });
    await expect(settleRecurringOnDeviceVisit(cold, "selected", new Date("2026-04-30T00:00:00Z")))
      .rejects.toThrow("RECURRING_TARGET_PROCESS_FAILED");
    expect(unwrap).toHaveBeenCalledTimes(1);
    expect((await db.collection(selected + "/recurringExecutions").get()).size).toBe(3);
  });

  it("방문 탐색에서 생략한 금액은 월별 원본에서 다시 검증하고 0원이면 지출을 만들지 않는다", async () => {
    await db.doc(legacy).set({ ...plan, amount: 0 });
    expect(await settleRecurringOnDeviceVisit(db, "selected", now)).toBe(0);
    expect((await db.collection(selected + "/ledgerTransactions").get()).empty).toBe(true);
    expect((await db.doc(legacy).get()).get("processedThroughMonth")).toBeUndefined();
    await db.doc(legacy).set(plan);
    expect(await settleRecurringOnDeviceVisit(db, "selected", now)).toBe(3);
  });

  it("누락 월을 반영할 때 불변 계획의 암호문은 유지하고 평문·불일치만 정정한다", async () => {
    await raw.doc(legacy).set(plan);
    expect(await settleRecurringOnDeviceVisit(db, "selected", new Date("2026-01-31T00:00:00Z"))).toBe(1);
    const canonical = selected + "/recurringPlans/phone";
    const [first, mirror] = await raw.getAll(raw.doc(canonical), raw.doc(legacy));
    for (const field of ["merchant", "amount", "category", "memo"]) {
      expect(mirror.get(field)).toBeUndefined();
      expect(mirror.get("privateFieldsV1." + field)).toEqual(expect.any(String));
    }
    await raw.doc(legacy).update({ "privateFieldsV1.memo": FieldValue.delete(), memo: plan.memo });
    await db.doc(legacy).set({ householdId: "selected", amount: 99 }, { merge: true });
    expect(await settleRecurringOnDeviceVisit(db, "selected", now)).toBe(2);
    const [last, synced] = await raw.getAll(raw.doc(canonical), raw.doc(legacy));
    expect(last.get("privateFieldsV1")).toEqual(first.get("privateFieldsV1"));
    expect(last.get("processingCheckpointVersion")).toBe(3);
    expect(synced.get("privateFieldsV1.merchant")).toBe(mirror.get("privateFieldsV1.merchant"));
    expect(synced.get("privateFieldsV1.category")).toBe(mirror.get("privateFieldsV1.category"));
    expect(synced.get("memo")).toBeUndefined();
    expect(synced.get("privateFieldsV1.memo")).toEqual(expect.any(String));
    expect((await db.doc(legacy).get()).data()).toMatchObject({ ...plan, processedThroughMonth: "2026-03" });
    expect((await db.collection(selected + "/recurringExecutions").get()).size).toBe(3);
    expect((await db.collection(selected + "/recurringExecutionReceipts").get()).size).toBe(3);
  });

  it("접속과 자정 예약이 겹쳐도 한 달에 한 번만 기록한다", async () => {
    // 두 경로 모두 같은 첫 달의 쓰기를 준비한 뒤 실제 SDK 커밋을 경합시킵니다.
    const runTransaction = raw.runTransaction.bind(raw);
    const attempts: number[] = [];
    const prepared: unknown[] = [];
    let release!: () => void;
    const bothPrepared = new Promise<void>(resolve => { release = resolve; });
    let finish!: () => void;
    const firstPageDone = new Promise<void>(resolve => { finish = resolve; });
    const observed = vi.spyOn(raw, "runTransaction").mockImplementation((operation, options) => {
      const index = attempts.push(0) - 1;
      return runTransaction(async transaction => {
        const attempt = ++attempts[index];
        // 양쪽이 함께 중단된 경우 두 번째 SDK 재시도는 읽기 잠금을 잡기 전에 기다립니다.
        if (index === 1 && attempt > 1) await firstPageDone;
        const result = await operation(transaction).catch(error => { release(); throw error; });
        if (index < 2 && attempt === 1) {
          prepared.push(result);
          if (prepared.length === 2) release();
          await bothPrepared;
        }
        return result;
      }, options);
    });
    const done = () => { release(); finish(); };
    const [visit, scheduled] = await Promise.allSettled([
      settleRecurringOnDeviceVisit(db, "selected", now).finally(done), midnight().finally(done),
    ]).finally(() => observed.mockRestore());
    if (visit.status === "rejected") throw visit.reason;
    if (scheduled.status === "rejected") throw scheduled.reason;
    const january = { kind: "created", planId: "phone", targetMonth: "2026-01" };
    expect(prepared).toMatchObject([january, january]);
    expect(attempts.slice(0, 2).some(count => count > 1)).toBe(true);
    const outcomes = scheduled.value?.targets.map(target => target.outcome.kind) ?? [];
    expect(outcomes).toHaveLength(3);
    expect(outcomes).not.toContain("FAILED");
    expect(visit.value + outcomes.filter(kind => kind === "SUCCEEDED").length).toBe(3);

    const rows = await db.collection(`${selected}/ledgerTransactions`).orderBy("accountingDate").get();
    const executions = await db.collection(`${selected}/recurringExecutions`).get();
    const receipts = await db.collection(`${selected}/recurringExecutionReceipts`).get();
    expect(rows.docs.map(doc => doc.get("accountingDate"))).toEqual(["2026-01-31", "2026-02-28", "2026-03-31"]);
    expect(executions.size).toBe(3);
    expect(receipts.size).toBe(3);
    for (const row of rows.docs) {
      const key = `phone:${row.get("accountingDate").slice(0, 7)}`;
      expect(executions.docs.map(doc => doc.data())).toContainEqual(expect.objectContaining({
        executionKey: key, ledgerTransactionId: row.id, status: "completed",
      }));
      expect(receipts.docs.map(doc => doc.data())).toContainEqual(expect.objectContaining({
        idempotencyKey: key, ledgerTransactionId: row.id, status: "completed",
      }));
    }
    expect((await db.collection("outboxEvents").get()).size).toBe(6);
    expect((await db.doc(legacy).get()).get("processedThroughMonth")).toBe("2026-03");
    expect((await db.doc(`${selected}/recurringPlans/phone`).get()).get("processedThroughMonth")).toBe("2026-03");
  }, 30_000);

  it("참여가 해제되거나 가구가 삭제되면 건너뛰고 복원 뒤에는 다음 페이지까지 정산한다", async () => {
    await raw.doc(selected).update({ devicePilot: false });
    expect(await settleRecurringOnDeviceVisit(db, "selected", now)).toBe(0);
    await raw.doc(selected).update({ devicePilot: true, lifecycleState: "deleted" });
    expect(await settleRecurringOnDeviceVisit(db, "selected", now)).toBe(0);
    expect((await db.doc(legacy).get()).get("processedThroughMonth")).toBeUndefined();
    await raw.doc(selected).update({ lifecycleState: "active" });
    const batch = db.batch();
    for (let i = 0; i < 100; i++) {
      batch.set(db.doc(`recurring_expenses/disabled-${i}`), { ...plan, isActive: false });
    }
    await batch.commit();
    expect(await settleRecurringOnDeviceVisit(db, "selected", now)).toBe(3);
    expect((await db.doc(legacy).get()).get("processedThroughMonth")).toBe("2026-03");
  });

  it("접속 처리 실패를 성공으로 숨기지 않고 기존 자정 예약이 누락분만 복구한다", async () => {
    await db.doc(legacy).update({ processedThroughMonth: "2026-01" });
    vi.spyOn(FirebaseTransactionalOutbox.prototype, "append").mockImplementationOnce(() => { throw new Error("TEST_COMMIT_FAILED"); });
    await expect(settleRecurringOnDeviceVisit(db, "selected", now)).rejects.toThrow("RECURRING_TARGET_PROCESS_FAILED");
    expect((await db.doc(legacy).get()).get("processedThroughMonth")).toBe("2026-01");
    await midnight();
    const rows = await db.collection(`${selected}/ledgerTransactions`).orderBy("accountingDate").get();
    expect(rows.docs.map(row => row.get("accountingDate"))).toEqual(["2026-02-28", "2026-03-31"]);
    expect(await settleRecurringOnDeviceVisit(db, "selected", now)).toBe(0);
  });

  it("자정 예약에서 중간 달을 저장하지 못하면 실패를 보고하고 접속 시 그 달부터 복구한다", async () => {
    const append = FirebaseTransactionalOutbox.prototype.append;
    const fault = vi.spyOn(FirebaseTransactionalOutbox.prototype, "append")
      .mockImplementation(function (this: FirebaseTransactionalOutbox, transaction, event) {
        append.call(this, transaction, event);
        if (event.payload.targetMonth === "2026-02") throw new Error("TEST_COMMIT_FAILED");
      });
    const page = await midnight();
    fault.mockRestore();
    expect(page?.targets).toMatchObject([
      { targetId: "phone:2026-01", outcome: { kind: "SUCCEEDED" } },
      { targetId: "phone:2026-02", outcome: { kind: "FAILED", retryable: true, code: "RECURRING_TARGET_PROCESS_FAILED" } },
    ]);
    expect((await db.doc(legacy).get()).get("processedThroughMonth")).toBe("2026-01");
    expect((await db.collection(`${selected}/recurringExecutionReceipts`).get()).size).toBe(1);
    expect((await db.collection("outboxEvents").get()).size).toBe(2);
    expect(await settleRecurringOnDeviceVisit(db, "selected", now)).toBe(2);
    const rows = await db.collection(`${selected}/ledgerTransactions`).orderBy("accountingDate").get();
    expect(rows.docs.map(doc => doc.get("accountingDate"))).toEqual(["2026-01-31", "2026-02-28", "2026-03-31"]);
    expect((await db.collection("outboxEvents").get()).size).toBe(6);
  });
});
