import type { Firestore } from "firebase-admin/firestore";
import { describe, expect, it, vi } from "vitest";
import { FirebaseShortcutHttpReceiptAdapter, Sha256ShortcutHttpHashAdapter } from "../../../src/adapters/firebase/payment-capture/firebaseShortcutHttpInfrastructure";
import { createShortcutHttpRequestProcessorApplication } from "../../../src/contexts/payment-capture/shortcut-ingestion/application/shortcutHttpRequestProcessorApplication";
import { createShortcutCardMessageParser } from "../../../src/contexts/payment-capture/shortcut-ingestion/public";
import type { ShortcutHttpPaymentIntakePort } from "../../../src/contexts/payment-capture/shortcut-ingestion/application/ports/out/shortcutHttpInboundPorts";
import { InMemoryFirestore } from "../../support/in-memory-firestore";

const message = "국민1234승인\n10,000원\n07/19 08:50 스타벅스";
const unsupportedNotification = "[카드알림]\nKB국민카드1234 승인\n10,000원\n07/19\n스타벅스";
function setup() {
  const memory = new InMemoryFirestore();
  const submit = vi.fn<ShortcutHttpPaymentIntakePort["submit"]>().mockResolvedValueOnce({ kind: "retryable-failure" }).mockResolvedValue({ kind: "created", transactionId: "transaction" });
  const retain = vi.fn().mockResolvedValue(undefined);
  const application = createShortcutHttpRequestProcessorApplication({
    credentials: { authorize: async () => ({ kind: "authorized", credential: { credentialId: "credential", actor: { principalUid: "uid", householdId: "house", actingMemberId: "member", capabilities: ["paymentCapture:submit"] } } }) },
    credentialGate: { evaluate: async () => ({ kind: "allowed" }) },
    receipts: new FirebaseShortcutHttpReceiptAdapter(memory as unknown as Firestore), hashes: new Sha256ShortcutHttpHashAdapter(),
    parser: createShortcutCardMessageParser(), intake: { submit }, messageDiagnostics: { retain },
  });
  const request = { bearerCredential: "credential", normalizedMessage: message, diagnosticRawMessage: message, requestedAt: "2026-07-19T00:00:00.000Z", idempotencyKey: "retry-key" };
  return { memory, application, request, submit, retain };
}

describe("[IOS-004][IOS-005] actual Shortcut parser and durable receipt replay", () => {
  it.each([
    ["[카드알림]\u2028KB Pay\u2029새 형식 12,000원", false],
    ["[카드알림]\r\nKBPay\r\n미지원 형식", false],
    ["[Web발신] [KB Pay 사용 알림] 신용 3210 09/14 15:42 3,500원 테스트가게 승인", false],
    ["[카드알림]\n테스트 대화방\n[KB Pay 사용 알림] 신용 3210 09/14 15:42 3,500원 테스트가게 승인", false],
    ["[카드알림]\nKB국민카드\n새 형식 12,000원", true],
    ["[카드알림]\n친구\n이건 [KB Pay 사용 알림] 문구야", true],
    ["[카드알림]\nKB Pay 안내\n새 형식 12,000원", true],
  ] as const)("[IOS-014] KB Pay 실패 진단만 제외하고 기존 거부 응답을 유지한다 (%#)", async (raw, keep) => {
    const subject = setup();
    const result = await subject.application.process({ ...subject.request, normalizedMessage: raw, diagnosticRawMessage: raw });
    expect(result).toEqual({ kind: "error", code: "UNSUPPORTED_MESSAGE", retryable: false });
    expect(subject.submit).not.toHaveBeenCalled();
    expect(subject.retain).toHaveBeenCalledTimes(keep ? 1 : 0);
  });

  it.each([
    ["[Web발신] OTP 123456", false],
    ["[카드알림]\n인\u200b증번호 123456", true],
  ] as const)("[IOS-016] 민감한 내용은 진단에서 제외하고 카드 알림에만 수신 상태를 기록한다 (%#)", async (raw, notification) => {
    const subject = setup();
    const credential = "households/house/shortcutCredentials/credential";
    subject.memory.seed(credential, { status: "active" });

    const result = await subject.application.process({
      ...subject.request, normalizedMessage: raw, diagnosticRawMessage: raw,
    });

    expect(result).toEqual({ kind: "error", code: "UNSUPPORTED_MESSAGE", retryable: false });
    expect(subject.memory.document(credential)).toEqual(notification
      ? { status: "active", cardNotificationAt: subject.request.requestedAt, cardNotificationStatus: "unsupported" }
      : { status: "active" });
    expect(subject.retain).not.toHaveBeenCalled();
    expect(subject.submit).not.toHaveBeenCalled();
    expect(JSON.stringify(subject.memory.documentsInCollection("shortcutHttpReceipts"))).not.toContain("123456");
  });

  it.each([
    [message.replace("국민", ""), "CARD_COMPANY_REQUIRED", 0, 500],
    [unsupportedNotification, "UNSUPPORTED_MESSAGE", 0, 500],
    [message.replace("국민", ""), "CARD_COMPANY_REQUIRED", 28_900, 100],
    [unsupportedNotification, "UNSUPPORTED_MESSAGE", 28_900, 100],
  ] as const)("[IOS-014] 거부 진단이 멈춰도 완료 기록부터 확정하고 남은 시간만큼만 대기한다 (%#)", async (raw, code, elapsed, limit) => {
    const subject = setup();
    const request = { ...subject.request, normalizedMessage: raw, diagnosticRawMessage: raw };
    let fail!: () => void;
    subject.retain.mockImplementation(() => new Promise<void>((_, reject) => {
      fail = () => reject(new Error("지연된 진단 실패"));
    }));
    vi.useFakeTimers({ now: Date.parse(request.requestedAt) + elapsed });
    try {
      let returned = false;
      const processing = subject.application.process(request).then(value => { returned = true; return value; });
      await vi.advanceTimersByTimeAsync(0);
      const receipts = subject.memory.documentsInCollection("shortcutHttpReceipts");
      expect(receipts).toHaveLength(1);
      expect(receipts[0].value).toMatchObject({
        status: "completed",
        result: { kind: "error", code, retryable: false },
      });
      expect(await subject.application.process(request)).toEqual(receipts[0].value.result);
      await vi.advanceTimersByTimeAsync(limit - 1);
      expect(returned).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(returned).toBe(true);
      expect(await processing).toEqual(receipts[0].value.result);
      fail();
      expect(await subject.application.process(request)).toEqual(receipts[0].value.result);
      expect(subject.submit).not.toHaveBeenCalled();
      expect(subject.retain).toHaveBeenCalledTimes(1);
      expect(subject.retain).toHaveBeenCalledWith(expect.objectContaining({
        rawMessage: raw, normalizedMessage: raw, parserRejectionCode: code,
      }));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
  it("[IOS-014] 파싱이 성공하면 진단 없이 결제 저장이 끝난 후 응답한다", async () => {
    const subject = setup();
    let commit!: () => void;
    subject.submit.mockReset().mockImplementation(() => new Promise(resolve => {
      commit = () => resolve({ kind: "created", transactionId: "stored" });
    }));
    vi.useFakeTimers({ now: Date.parse(subject.request.requestedAt) });
    try {
      let returned = false;
      const processing = subject.application.process(subject.request).then(value => { returned = true; return value; });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(subject.retain).not.toHaveBeenCalled();
      expect(returned).toBe(false);
      expect(subject.memory.documentsInCollection("shortcutHttpReceipts")[0].value.status).toBe("processing");
      commit();
      const result = await processing;
      expect(result).toMatchObject({ kind: "success", transaction: { kind: "created", transactionId: "stored" } });
      expect(subject.memory.documentsInCollection("shortcutHttpReceipts")[0].value).toMatchObject({ status: "completed", result });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([true, false])("[IOS-005] 중복 요청은 400ms 안에 완료된 결과를 반환하고 미완료만 재시도한다 (완료 %s)", async completed => {
    const memory = new InMemoryFirestore();
    const store = new FirebaseShortcutHttpReceiptAdapter(memory as unknown as Firestore);
    const input = { receiptKey: "concurrent", payloadHash: "message" };
    const result = { kind: "error" as const, code: "CARD_COMPANY_REQUIRED" as const, retryable: false };
    vi.useFakeTimers();
    try {
      const first = await store.claim(input);
      if (first.kind !== "claimed") throw new Error("initial lease missing");
      expect(await store.claim(input)).toEqual({ kind: "in-progress" });
      const reads = vi.spyOn(memory, "document");
      const waiting = store.waitForCompletion(input.receiptKey);
      await vi.advanceTimersByTimeAsync(380);
      if (completed) {
        await store.finish({ receiptKey: input.receiptKey, leaseToken: first.leaseToken, result });
      }
      await vi.advanceTimersByTimeAsync(20);
      expect(await waiting).toEqual(completed ? result : {
        kind: "error", code: "PAYMENT_INTAKE_TEMPORARILY_UNAVAILABLE", retryable: true,
      });
      if (!completed) expect(reads.mock.calls.length).toBeLessThanOrEqual(5);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("만료된 요청은 뒤늦게 종료되어도 새 요청의 처리와 완료 결과를 바꾸지 않는다", async () => {
    const store = new FirebaseShortcutHttpReceiptAdapter(new InMemoryFirestore() as unknown as Firestore);
    const input = { receiptKey: "late-worker", payloadHash: "message" };
    const result = { kind: "error" as const, code: "CARD_COMPANY_REQUIRED" as const, retryable: false };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const first = await store.claim(input);
      vi.setSystemTime(Date.now() + 31_000);
      const second = await store.claim(input);
      if (first.kind !== "claimed" || second.kind !== "claimed") throw new Error("expected both leases");
      const stale = { receiptKey: input.receiptKey, leaseToken: first.leaseToken };
      expect(await store.finish(stale)).toBe(false);
      expect(await store.claim(input)).toEqual({ kind: "in-progress" });
      expect(await store.finish({ receiptKey: input.receiptKey, leaseToken: second.leaseToken, result })).toBe(true);
      expect(await store.finish({ ...stale, result: { kind: "error", code: "RATE_LIMITED", retryable: true } })).toBe(false);
      expect(await store.claim(input)).toEqual({ kind: "completed", result });
    } finally {
      vi.useRealTimers();
    }
  });
  it("retryable attempt preserves first receivedAt and parsed input across a later retry and returns the identical stored result", async () => {
    const subject = setup();
    expect(await subject.application.process(subject.request)).toMatchObject({ kind: "error", retryable: true });
    const result = await subject.application.process({ ...subject.request, requestedAt: "2027-01-01T00:00:00.000Z" });
    expect(result).toMatchObject({ kind: "success", transaction: { kind: "created", transactionId: "transaction" } });
    expect(subject.submit.mock.calls[0][0]).toEqual(subject.submit.mock.calls[1][0]);
    expect(await subject.application.process({ ...subject.request, requestedAt: "2027-01-02T00:00:00.000Z" })).toEqual(result);
    expect(subject.submit).toHaveBeenCalledTimes(2);
    expect(subject.retain).not.toHaveBeenCalled();
  });

  it("[IOS-003] stable parser rejection and diagnostics are retained once; same-key retries never replace them", async () => {
    const subject = setup();
    const request = { ...subject.request, normalizedMessage: message.replace("국민", ""), diagnosticRawMessage: message.replace("국민", "") };
    const first = await subject.application.process(request);
    expect(first).toEqual({ kind: "error", code: "CARD_COMPANY_REQUIRED", retryable: false });
    expect(await subject.application.process({ ...request, requestedAt: "2026-07-20T00:00:00.000Z" })).toEqual(first);
    expect(subject.submit).not.toHaveBeenCalled();
    expect(await subject.application.process(subject.request)).toEqual({ kind: "error", code: "IDEMPOTENCY_PAYLOAD_MISMATCH", retryable: false });
    expect(subject.retain).toHaveBeenCalledTimes(1);
    expect(subject.retain.mock.calls[0][0].parserRejectionCode).toBe("CARD_COMPANY_REQUIRED");
  });
});
