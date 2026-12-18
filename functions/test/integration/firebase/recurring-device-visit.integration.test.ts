import { deleteApp, initializeApp, type App } from "firebase-admin/app";
import { getFirestore, type Firestore } from "firebase-admin/firestore";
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

  it("접속과 자정 예약이 겹쳐도 한 달에 한 번만 기록한다", async () => {
    await Promise.all([settleRecurringOnDeviceVisit(db, "selected", now), midnight()]);
    expect((await db.collection(`${selected}/ledgerTransactions`).get()).size).toBe(3);
    expect((await db.collection(`${selected}/recurringExecutions`).get()).size).toBe(3);
    expect((await db.collection("outboxEvents").get()).size).toBe(6);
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
});
