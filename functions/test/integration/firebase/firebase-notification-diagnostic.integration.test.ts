import { createAndroidProviderParserApplication } from "../../../src/contexts/payment-capture/android-payment-ingestion/application/androidProviderParserApplication";
import { resolvePaymentOccurrenceYear } from "../../../src/contexts/payment-capture/intake/public";
import { deleteApp, initializeApp, type App } from "firebase-admin/app";
import { getFirestore, type Firestore } from "firebase-admin/firestore";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { FirebaseDiagnosticDocumentStore } from "../../../src/adapters/firebase/payment-capture/firebaseDiagnosticDocumentStore";
import { FirebaseCaptureMembershipResolver } from "../../../src/adapters/firebase/payment-capture/firebaseCaptureMembershipResolver";
import { createNotificationDiagnosticCallableHandler } from "../../../src/bootstrap/firebaseNotificationDiagnostic";
import { createDiagnosticRetentionApplication } from "../../../src/contexts/payment-capture/android-payment-ingestion/application/diagnosticRetentionApplication";

const PROJECT_ID = "demo-household-account-diagnostics";
const describeWithFirestoreEmulator = process.env.FIRESTORE_EMULATOR_HOST
  ? describe
  : describe.skip;

let app: App;
let database: Firestore;

async function clearEmulator(): Promise<void> {
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  if (host === undefined) return;
  const response = await fetch(
    `http://${host}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`,
    { method: "DELETE" },
  );
  if (!response.ok) {
    throw new Error(`Firestore emulator clear failed: ${response.status}`);
  }
}

function payload() {
  return {
    packageName: "com.kbcard.cxh.appcard",
    title: "KB국민카드",
    text: "후불교통(신용)",
    bigText: "후불교통(신용)\n22건 30,550원\n10/14 결제예정",
    textLines: ["후불교통(신용)", "22건 30,550원", "10/14 결제예정"],
    fullText: "KB국민카드\n후불교통(신용)\n22건 30,550원\n10/14 결제예정",
    postedAtMillis: 1_768_879_800_000,
  };
}

describeWithFirestoreEmulator("Firebase notification diagnostic adapter", () => {
  beforeAll(() => {
    app = initializeApp({ projectId: PROJECT_ID }, `diagnostics-${Date.now()}`);
    database = getFirestore(app);
  });

  beforeEach(clearEmulator);

  afterAll(async () => {
    if (app !== undefined) await deleteApp(app);
  });

  it("활성 membership을 확인하고 파싱에 실패한 원문만 실패 사유와 함께 보존한다", async () => {
    const principalUid = "diagnostic-user";
    const householdId = "diagnostic-household";
    const memberId = "diagnostic-member";
    const household = database.collection("households").doc(householdId);
    await Promise.all([
      household.set({ lifecycleState: "active" }),
      household
        .collection("memberships")
        .doc(principalUid)
        .set({ lifecycleState: "active", householdId, memberId }),
      household
        .collection("members")
        .doc(memberId)
        .set({ lifecycleState: "active", displayName: "진단 사용자" }),
      database
        .collection("users")
        .doc(principalUid)
        .collection("householdMembershipViews")
        .doc(householdId)
        .set({ lifecycleState: "active", householdId, memberId }),
    ]);

    const handler = createNotificationDiagnosticCallableHandler({
      memberships: new FirebaseCaptureMembershipResolver(database),
      diagnostics: createDiagnosticRetentionApplication(
        new FirebaseDiagnosticDocumentStore(database),
        createAndroidProviderParserApplication({ resolveOccurrenceYear: resolvePaymentOccurrenceYear }),
      ),
      now: () => "2026-07-21T01:02:03.000Z",
    });

    const kbPay = { ...payload(), title: "승인", text: "12,000원", bigText: "", textLines: [] };
    const excluded = await handler.handle({ principalUid, data: kbPay });
    expect(excluded.result).toMatchObject({ kind: "Skipped", reason: "EXCLUDED" });
    const unknown = { ...kbPay, packageName: "com.kbcard.kbkookmincard" };
    const first = await handler.handle({ principalUid, data: unknown });
    const captureFailure = { observationId: "observation.android.failure-1", stage: "SUBMIT", code: "CALLABLE_UNAVAILABLE" };
    const second = await handler.handle({ principalUid, data: { ...unknown, captureFailure } });
    expect(first.result.kind).toBe("Collected");
    expect(second.result.kind).toBe("Collected");

    const ignored = await handler.handle({ principalUid, data: { ...payload(), captureFailure } });
    expect(ignored.result).toMatchObject({ kind: "Skipped", reason: "PARSED" });
    const sensitive = await handler.handle({ principalUid, data: { ...unknown, bigText: "인증번호 123456" } });
    expect(sensitive.result).toMatchObject({ kind: "Skipped", parserCode: "SENSITIVE_CONTENT" });
    const logs = await database.collection("notification_debug_logs").get();
    expect(logs.size).toBe(2);
    expect(logs.docs[0].id).not.toBe(logs.docs[1].id);
    expect(logs.docs.map((doc) => doc.data().captureFailure).filter(Boolean)).toEqual([captureFailure]);
    for (const document of logs.docs) {
      expect(document.data()).toMatchObject({
        householdId,
        memberId,
        packageName: "com.kbcard.kbkookmincard",
        source: "kb-card",
        sourceType: "kb-card",
        parserOutcome: "rejected",
        parserRejectionCode: "PARSE_FAILED",
        fullText: "승인\n12,000원",
        postedAtMillis: 1_768_879_800_000,
        collectedAt: "2026-07-21T01:02:03.000Z",
      });
      expect(document.data()).toHaveProperty("createdAt");
      expect(document.data()).not.toHaveProperty("expiresAt");
      expect(document.data()).not.toHaveProperty("authToken");
      expect(document.data()).not.toHaveProperty("fcmFid");
      expect(document.data()).not.toHaveProperty("householdAccessKey");
    }
  });

  it("인증되지 않은 요청은 진단 컬렉션을 만들지 않는다", async () => {
    const handler = createNotificationDiagnosticCallableHandler({
      memberships: new FirebaseCaptureMembershipResolver(database),
      diagnostics: createDiagnosticRetentionApplication(
        new FirebaseDiagnosticDocumentStore(database),
        createAndroidProviderParserApplication({ resolveOccurrenceYear: resolvePaymentOccurrenceYear }),
      ),
    });

    await expect(handler.handle({ data: { ...payload(), captureFailure: {
      observationId: "observation-1", stage: "SCOPE", code: "AUTH_REQUIRED",
    } } })).rejects.toMatchObject({
      callableCode: "unauthenticated",
      domainCode: "AUTH_REQUIRED",
    });
    expect((await database.collection("notification_debug_logs").get()).empty).toBe(
      true,
    );
  });
});
