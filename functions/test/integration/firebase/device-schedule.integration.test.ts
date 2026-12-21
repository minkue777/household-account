import { randomBytes } from "node:crypto";
import { deleteApp, initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { describe, expect, it, vi } from "vitest";
import { answerDeviceWork, runDeviceWork } from "../../../src/adapters/firebase/privacy/deviceWork";
import { privacyFirestore } from "../../../src/adapters/firebase/privacy/householdPrivacy";
import { recordDeviceMarketClosing } from "../../../src/adapters/firebase/portfolio/deviceMarketClosings";
import { settleDeviceVisit } from "../../../src/operations/scheduling/deviceVisit";
import { createRecurringScheduledPages } from "../../../src/operations/scheduling/recurringScheduledPages";
import { createInboxReceiver } from "../../../../web/src/platform/privacy/deviceInbox";
import { processDeviceBatch } from "../../../../web/src/platform/privacy/deviceWorkFields";

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("기기 보유 키로 미접속 정산", () => {
  it("기존 암호문과 23:55 관측을 실제 웹 암복호화로 처리하고 반복 접속에도 한 번만 반영한다", async () => {
    const projectId = "demo-device-schedule";
    const app = initializeApp({ projectId }, projectId);
    const raw = getFirestore(app);
    const householdId = randomBytes(12).toString("hex");
    const subject = { householdId, uid: "user", memberId: "member", session: randomBytes(32).toString("hex") };
    const base = "households/" + householdId;
    const keyBytes = randomBytes(32);
    const key = await crypto.subtle.importKey("raw", new Uint8Array(keyBytes), "HKDF", false, ["deriveKey"]);
    const receiver = await createInboxReceiver(key, householdId);
    const kms = vi.fn(async (): Promise<never> => { throw new Error("KMS_FORBIDDEN"); });
    const initial = privacyFirestore(raw, { wrap: kms, unwrap: async () => keyBytes });
    const db = privacyFirestore(raw, { wrap: kms, unwrap: kms });
    const ref = raw.doc(base + "/deviceWork/user/sessions/" + subject.session);
    const seen = new Set<string>();
    const errors: unknown[] = [];
    const stop = ref.onSnapshot(snapshot => {
      const data = snapshot.data();
      if (!data || data.answer || seen.has(data.messageId)) return;
      const { packet, messageId } = data;
      seen.add(messageId);
      const aad = JSON.stringify(["device-work-v1", householdId, subject.memberId, subject.uid, subject.session, messageId]);
      void receiver.open(messageId, packet).then(body => processDeviceBatch(key, householdId, aad, body))
        .then(answer => answerDeviceWork(db, subject, messageId, answer)).catch(error => errors.push(error));
    });
    try {
      await raw.doc("operations/devicePrivacyPilot").set({ version: 1, householdId, enabledAt: Timestamp.fromMillis(1000),
        inboxReady: true, inboxPublicKey: receiver.publicKey });
      await raw.doc(base).set({ householdId, encryptionVersion: 1, encryptedHouseholdKey: "fixture", devicePilot: true });
      await raw.doc(base + "/memberships/user").set({ householdId, memberId: subject.memberId,
        principalUid: subject.uid, lifecycleState: "active", status: "active" });
      await raw.doc(base + "/members/member").set({ householdId, memberId: subject.memberId,
        linkedPrincipalUid: subject.uid, lifecycleState: "active" });
      await initial.doc(base + "/assets/gold").set({ householdId, type: "gold", subType: "physical",
        currentBalance: 999, quantity: 2, aggregateVersion: 1, lifecycleState: "active" });
      await initial.doc(base + "/recurringPlans/phone").set({ householdId, creatorMemberId: "member",
        planId: "phone", merchant: "통신비", categoryId: "fixed", amountInWon: 28000, dayOfMonth: 18,
        active: true, firstApplicableMonth: "2026-02" });
      await initial.doc(base + "/assets/sold/positionHistory/record").set({
        householdId, assetId: "sold", positionId: "etf", instrument: { market: "KRX", code: "102110" },
        snapshotDate: "2026-03-16", quantity: 5, observedAt: "2026-03-16T06:00:00Z", sourceVersion: 1, operation: "update",
      });
      await raw.doc(base + "/deviceDividendDisclosures/etf").set({
        status: "pending", observedAt: "2026-03-17T10:00:00Z", sourceAssetIds: ["sold"],
        disclosure: { source: "KIND", sourceDisclosureId: "20260310000123", disclosureState: "active",
          instrumentCode: "102110", instrumentName: "ETF", perShareAmount: 120, recordDate: "2026-03-16",
          paymentDate: "2026-03-18", disclosedAt: "2026-03-10", sourceReferenceHash: "test" },
      });
      vi.stubEnv("DEVICE_ONLY_HOUSEHOLD_ID", householdId);
      const now = new Date("2026-03-21T08:00:00Z");
      const job = createRecurringScheduledPages({
        database: db, asOfDate: "2026-03-21", processedAt: now.toISOString(), pageSize: 20,
      });
      const page = await job.nextPage();
      expect(page?.targets).toEqual([]);
      const signal = raw.doc(base + "/deviceSignals/captures");
      const changedAt = Timestamp.fromMillis(1000);
      await signal.set({ changedAt, notificationRetry: "existing" });
      for (const date of [17, 18, 19]) {
        const local = "2026-03-" + date;
        const observedAt = local + "T14:55:00.000Z";
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date(observedAt));
        await recordDeviceMarketClosing(db, householdId, local, observedAt, {
          async getQuote() { return { kind: "success", quote: { priceInWon: date * 1000, observedAt, provider: "fixture" } }; },
        });
        vi.useRealTimers();
      }
      expect(seen.size).toBe(0);
      const revision = (await signal.get()).get("settlementRevision");
      expect(revision).toBeInstanceOf(Timestamp);
      const settle = () => runDeviceWork(db, subject, () => settleDeviceVisit(db, householdId, now));
      await settle();
      await settle();
      const projection = "dividend_snapshots/" + householdId + "_2026";
      expect((await raw.doc(projection).get()).get("monthlyAmounts")).toBeUndefined();
      const march = await runDeviceWork(db, subject, async () => (await db.doc(projection).get()).get("monthlyAmounts")[2]);
      expect(march).toBe(600);
      expect((await raw.doc(base + "/deviceSignals/dividends").get()).get("projectionDirty")).toBe(false);
      expect((await signal.get()).data()).toMatchObject({
        changedAt, notificationRetry: "existing", settlementRevision: revision,
      });
      const observedAt = "2026-03-21T14:55:00.000Z";
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(observedAt));
      await recordDeviceMarketClosing(db, householdId, "2026-03-21", observedAt, {
        async getQuote() { return { kind: "success", quote: { priceInWon: 21000, observedAt, provider: "fixture" } }; },
      });
      vi.useRealTimers();
      expect((await signal.get()).get("settlementRevision")).not.toEqual(revision);
      await runDeviceWork(db, subject, () => settleDeviceVisit(db, householdId, new Date(observedAt)));
      const totals = await runDeviceWork(db, subject, async () =>
        (await db.collection(base + "/assetSnapshots").orderBy("localDate").get()).docs.map(doc => doc.get("total")));
      expect(totals).toEqual([34000, 36000, 38000, 42000]);
      expect((await raw.collection(base + "/ledgerTransactions").get()).size).toBe(2);
      for (const doc of (await raw.collection(base + "/assetSnapshots").get()).docs) {
        expect(doc.get("total")).toBeUndefined();
        expect(doc.get("privateFieldsV1.total")).toEqual(expect.any(String));
        expect(doc.get("finalized")).toBe(true);
      }
      expect(errors).toEqual([]);
      expect(seen.size).toBeGreaterThan(0);
      expect(kms).not.toHaveBeenCalled();
    } finally {
      stop();
      vi.useRealTimers();
      vi.unstubAllEnvs();
      await deleteApp(app);
    }
  }, 45000);
});
