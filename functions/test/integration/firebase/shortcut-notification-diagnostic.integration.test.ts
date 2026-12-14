import { deleteApp, initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { describe, expect, it, vi } from "vitest";
import { FirebaseShortcutMessageDiagnosticAdapter } from "../../../src/adapters/firebase/payment-capture/firebaseShortcutMessageDiagnostic";
import { FirebaseShortcutHttpReceiptAdapter, Sha256ShortcutHttpHashAdapter } from "../../../src/adapters/firebase/payment-capture/firebaseShortcutHttpInfrastructure";
import { createShortcutHttpRequestProcessorApplication } from "../../../src/contexts/payment-capture/shortcut-ingestion/application/shortcutHttpRequestProcessorApplication";
import { createShortcutCardMessageParser } from "../../../src/contexts/payment-capture/shortcut-ingestion/public";

const emulator = process.env.FIRESTORE_EMULATOR_HOST ? describe : describe.skip;
emulator("[IOS-014] 앱 알림 한 건 진단", () => {
  it("지정한 거절 요청의 재전송만 한 번 보존하며 만료·다른 키·민감 문구는 제외한다", async () => {
    const app = initializeApp({ projectId: "demo-shortcut-notice" }, "shortcut-notice");
    const db = getFirestore(app);
    const hashes = new Sha256ShortcutHttpHashAdapter();
    const householdId = "house-" + Date.now();
    const actor = { principalUid: "user", householdId, actingMemberId: "member", capabilities: ["paymentCapture:submit"] } as const;
    const submit = vi.fn();
    const processor = createShortcutHttpRequestProcessorApplication({
      credentials: { authorize: async ({ bearerCredential }) => bearerCredential
        ? { kind: "authorized", credential: { credentialId: bearerCredential, actor } }
        : { kind: "unauthenticated", code: "AUTH_REQUIRED" } },
      credentialGate: { evaluate: async () => ({ kind: "allowed" }) },
      parser: createShortcutCardMessageParser(), hashes, intake: { submit },
      receipts: new FirebaseShortcutHttpReceiptAdapter(db),
      messageDiagnostics: new FirebaseShortcutMessageDiagnosticAdapter(db),
    });
    const key = householdId + "-key";
    const ref = db.doc("households/" + householdId + "/shortcutNotificationDiagnostics/" + hashes.hash(key));
    const raw = " [카드알림]\r\n대화방\r\n테스트 승인 100원 ";
    const send = (text: string, credential = key) => processor.process({
      bearerCredential: credential, normalizedMessage: text.trim(),
      diagnosticRawMessage: text, requestedAt: new Date().toISOString(),
    });
    const arm = (text: string, ms = 60_000) => ref.set({
      expectedPayloadHash: hashes.hash(text.trim()), expiresAt: Timestamp.fromMillis(Date.now() + ms),
    });
    try {
      const rejected = { kind: "error", code: "UNSUPPORTED_MESSAGE", retryable: false };
      expect(await send(raw)).toEqual(rejected);
      expect((await ref.get()).exists).toBe(false);
      for (const ms of [-1, 3 * 60 * 60 * 1000]) {
        await arm(raw, ms);
        expect(await send(raw)).toEqual(rejected);
        expect((await ref.get()).get("rawMessage")).toBeUndefined();
      }
      const secret = raw + " 인\u200b 증번호 123456";
      await arm(secret);
      expect(await send(secret)).toEqual(rejected);
      expect((await ref.get()).get("rawMessage")).toBeUndefined();
      const fresh = raw + " 새 테스트";
      await arm(fresh);
      expect(await send(fresh)).toEqual(rejected);
      expect((await ref.get()).get("rawMessage")).toBe(fresh);
      await arm(raw);
      await send(raw, key + "-other");
      await send(raw + "다른 내용");
      expect((await ref.get()).get("rawMessage")).toBeUndefined();
      const results = await Promise.all([send(raw), send(raw.trim())]);
      expect(results).toEqual([rejected, rejected]);
      const captured = await ref.get();
      expect([raw, raw.trim()]).toContain(captured.get("rawMessage"));
      expect(captured.get("parserRejectionCode")).toBe("UNSUPPORTED_MESSAGE");
      expect(await send(raw)).toEqual(rejected);
      expect((await ref.get()).updateTime).toEqual(captured.updateTime);
      expect(submit).not.toHaveBeenCalled();
      expect((await db.collection("notification_debug_logs").where("householdId", "==", householdId).get()).empty).toBe(true);
    } finally {
      await deleteApp(app);
    }
  });
});
