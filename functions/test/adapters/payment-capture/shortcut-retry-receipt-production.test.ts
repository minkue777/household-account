import type { Firestore } from "firebase-admin/firestore";
import { describe, expect, it, vi } from "vitest";
import { FirebaseShortcutHttpReceiptAdapter, Sha256ShortcutHttpHashAdapter } from "../../../src/adapters/firebase/payment-capture/firebaseShortcutHttpInfrastructure";
import { createShortcutHttpRequestProcessorApplication } from "../../../src/contexts/payment-capture/shortcut-ingestion/application/shortcutHttpRequestProcessorApplication";
import { createShortcutCardMessageParser } from "../../../src/contexts/payment-capture/shortcut-ingestion/public";
import type { ShortcutHttpPaymentIntakePort } from "../../../src/contexts/payment-capture/shortcut-ingestion/application/ports/out/shortcutHttpInboundPorts";
import { InMemoryFirestore } from "../../support/in-memory-firestore";

const message = "국민1234승인\n10,000원\n07/19 08:50 스타벅스";
function setup(notificationTest?: { until: number; hashes: string[] }) {
  const memory = new InMemoryFirestore();
  const submit = vi.fn<ShortcutHttpPaymentIntakePort["submit"]>().mockResolvedValueOnce({ kind: "retryable-failure" }).mockResolvedValue({ kind: "created", transactionId: "transaction" });
  const retain = vi.fn().mockResolvedValue(undefined);
  const application = createShortcutHttpRequestProcessorApplication({
    ...(notificationTest ? { notificationTest } : {}),
    credentials: { authorize: async () => ({ kind: "authorized", credential: { credentialId: "credential", actor: { principalUid: "uid", householdId: "house", actingMemberId: "member", capabilities: ["paymentCapture:submit"] } } }) },
    credentialGate: { evaluate: async () => ({ kind: "allowed" }) },
    receipts: new FirebaseShortcutHttpReceiptAdapter(memory as unknown as Firestore), hashes: new Sha256ShortcutHttpHashAdapter(),
    parser: createShortcutCardMessageParser(), intake: { submit }, messageDiagnostics: { retain },
  });
  const request = { bearerCredential: "credential", normalizedMessage: message, diagnosticRawMessage: message, requestedAt: "2026-07-19T00:00:00.000Z", idempotencyKey: "retry-key" };
  return { memory, application, request, submit, retain };
}

describe("[IOS-004][IOS-005] actual Shortcut parser and durable receipt replay", () => {
  it("임시 대화방 테스트는 지정한 키·제목·문구·기간만 허용하고 같은 거래를 반복 등록하지 않는다", async () => {
    const text = "테스트방\n[Web발신]\n삼성1234승인 김*원\n9,900원 일시불\n07/19 08:50 상점\n누적111,000원";
    const hash = new Sha256ShortcutHttpHashAdapter();
    const test = { until: Date.parse("2026-07-19T00:20:00Z"), hashes: [hash.hash("credential\n" + text)] };
    const subject = setup(test);
    subject.submit.mockReset().mockResolvedValue({ kind: "created", transactionId: "expense" });
    const send = (body: string, at = subject.request.requestedAt) => {
      const raw = "[카드알림]\n" + body;
      return subject.application.process({ ...subject.request, idempotencyKey: "", requestedAt: at, normalizedMessage: raw, diagnosticRawMessage: raw });
    };
    for (const other of [text.replace("테스트방", "다른방"), text.replace("9,900", "9,800"), text + "\nOTP 123456"]) {
      expect(await send(other)).toMatchObject({ kind: "error", code: "UNSUPPORTED_MESSAGE" });
    }
    expect(await send(text, "2026-07-19T00:20:00Z")).toMatchObject({ kind: "error", code: "UNSUPPORTED_MESSAGE" });
    const allowed = test.hashes[0];
    test.hashes[0] = hash.hash("other\n" + text);
    expect(await send(text)).toMatchObject({ kind: "error", code: "UNSUPPORTED_MESSAGE" });
    test.hashes[0] = allowed;
    expect(subject.submit).not.toHaveBeenCalled();
    const created = await send(text);
    expect(created).toMatchObject({ kind: "success", transaction: { kind: "created" } });
    expect(await send(text.replace(/\n/g, "\r\n"))).toEqual(created);
    expect(subject.submit).toHaveBeenCalledTimes(1);
    expect(subject.submit.mock.calls[0][0].parsed).toMatchObject({ merchant: "상점", amountInWon: 9900 });
    expect(subject.retain).not.toHaveBeenCalled();
  });
  it.each([
    ["승인", 0, 500], ["거부", 0, 500],
    ["승인", 28_900, 100], ["거부", 28_900, 100],
  ] as const)("[IOS-014] %s 진단만 멈춰도 완료 기록부터 확정하고 요청 경과 %i ms에 따라 대기를 제한한다", async (outcome, elapsed, limit) => {
    const subject = setup();
    const accepted = outcome === "승인";
    const raw = accepted ? message : message.replace("국민", "");
    const request = { ...subject.request, normalizedMessage: raw, diagnosticRawMessage: raw };
    subject.submit.mockReset().mockResolvedValue({ kind: "created", transactionId: "transaction" });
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
        result: accepted ? { kind: "success", transaction: { kind: "created" } }
          : { kind: "error", code: "CARD_COMPANY_REQUIRED", retryable: false },
      });
      expect(await subject.application.process(request)).toEqual(receipts[0].value.result);
      await vi.advanceTimersByTimeAsync(limit - 1);
      expect(returned).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(returned).toBe(true);
      expect(await processing).toEqual(receipts[0].value.result);
      fail();
      expect(await subject.application.process(request)).toEqual(receipts[0].value.result);
      expect(subject.submit).toHaveBeenCalledTimes(accepted ? 1 : 0);
      expect(subject.retain).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
  it("[IOS-014] 진단 제한 시간이 지나도 결제 저장이 끝나기 전에는 응답하지 않는다", async () => {
    const subject = setup();
    let commit!: () => void;
    subject.submit.mockReset().mockImplementation(() => new Promise(resolve => {
      commit = () => resolve({ kind: "created", transactionId: "stored" });
    }));
    subject.retain.mockImplementation(() => new Promise<void>(() => {}));
    vi.useFakeTimers({ now: Date.parse(subject.request.requestedAt) });
    try {
      let returned = false;
      const processing = subject.application.process(subject.request).then(value => { returned = true; return value; });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(subject.retain).toHaveBeenCalledTimes(1);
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
    expect(subject.retain).toHaveBeenCalledTimes(2);
  });

  it("[IOS-003] stable parser rejection and diagnostics are retained once; same-key retries never replace them", async () => {
    const subject = setup();
    const request = { ...subject.request, normalizedMessage: message.replace("국민", ""), diagnosticRawMessage: message.replace("국민", "") };
    const first = await subject.application.process(request);
    expect(first).toEqual({ kind: "error", code: "CARD_COMPANY_REQUIRED", retryable: false });
    expect(await subject.application.process({ ...request, requestedAt: "2026-07-20T00:00:00.000Z" })).toEqual(first);
    expect(subject.submit).not.toHaveBeenCalled();
    expect(subject.retain).toHaveBeenCalledTimes(1);
    expect(subject.retain.mock.calls[0][0].parserOutcome).toEqual({ kind: "rejected", code: "CARD_COMPANY_REQUIRED" });
    expect(await subject.application.process(subject.request)).toEqual({ kind: "error", code: "IDEMPOTENCY_PAYLOAD_MISMATCH", retryable: false });
  });
});
