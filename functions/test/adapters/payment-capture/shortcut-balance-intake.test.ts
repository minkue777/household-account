import type { Firestore } from "firebase-admin/firestore";
import { describe, expect, it, vi } from "vitest";
import {
  FirebaseShortcutCaptureIntakeAdapter, FirebaseShortcutHttpReceiptAdapter, Sha256ShortcutHttpHashAdapter,
} from "../../../src/adapters/firebase/payment-capture/firebaseShortcutHttpInfrastructure";
import {
  FirebaseCaptureSubmissionReceiptStore, Sha256CapturePayloadFingerprint,
} from "../../../src/adapters/firebase/payment-capture/firebaseCaptureSubmissionReceiptStore";
import {
  createCaptureBranchSubmissionApplication, type CaptureBranchSubmissionDependencies,
} from "../../../src/contexts/payment-capture/android-payment-ingestion/application/captureBranchSubmissionApplication";
import { createCaptureSubmissionApplication } from "../../../src/contexts/payment-capture/android-payment-ingestion/application/captureSubmissionApplication";
import type { PaymentExchangeRatePort } from "../../../src/contexts/payment-capture/android-payment-ingestion/application/ports/out/paymentExchangeRatePort";
import { createShortcutHttpRequestProcessorApplication } from "../../../src/contexts/payment-capture/shortcut-ingestion/application/shortcutHttpRequestProcessorApplication";
import { createShortcutHttpInboundHandler } from "../../../src/contexts/payment-capture/shortcut-ingestion/adapters/in/http/shortcutHttpInboundHandler";
import { createShortcutCardMessageParser, createShortcutValueNormalizer } from "../../../src/contexts/payment-capture/shortcut-ingestion/public";
import { InMemoryFirestore } from "../../support/in-memory-firestore";

const receivedAt = "2026-12-15T16:05:07+09:00";
const credentialPath = "households/house/shortcutCredentials/credential";
const expense = "[카드알림]\n결제 완료 3,500원\n테스트약국\n희망화성지역화폐 총 보유 잔액 96,500원";

function setup(message: string, exchangeRates?: PaymentExchangeRatePort) {
  const memory = new InMemoryFirestore();
  memory.seed(credentialPath, { status: "active" });
  const db = memory as unknown as Firestore;
  const record = vi.fn<CaptureBranchSubmissionDependencies["transactions"]["record"]>().mockResolvedValue({
    kind: "recorded", transactionId: "expense", editable: true, captureLineageId: "lineage", aggregateVersion: 1,
  });
  const balance = vi.fn<CaptureBranchSubmissionDependencies["balances"]["recordBalanceObservation"]>().mockResolvedValue({
    kind: "forbidden", code: "BALANCE_TRACKING_DISABLED",
  });
  const branches = createCaptureBranchSubmissionApplication({
    receipts: new FirebaseCaptureSubmissionReceiptStore(db), payloads: new Sha256CapturePayloadFingerprint(),
    transactions: { record }, balances: { recordBalanceObservation: balance },
  });
  const processor = createShortcutHttpRequestProcessorApplication({
    credentials: { authorize: async () => ({ kind: "authorized", credential: {
      credentialId: "credential", actor: { principalUid: "uid", householdId: "house", actingMemberId: "member", capabilities: ["paymentCapture:submit"] },
    } }) },
    credentialGate: { evaluate: async () => ({ kind: "allowed" }) },
    receipts: new FirebaseShortcutHttpReceiptAdapter(db), hashes: new Sha256ShortcutHttpHashAdapter(),
    parser: createShortcutCardMessageParser(),
    intake: new FirebaseShortcutCaptureIntakeAdapter(createCaptureSubmissionApplication({ branches }), exchangeRates),
  });
  const handler = createShortcutHttpInboundHandler({
    limits: { maxBodyBytes: 16384, maxMessageChars: 4096, maxIdempotencyKeyChars: 160 },
    normalizer: createShortcutValueNormalizer(), ingressGate: { evaluateIp: async () => ({ kind: "allowed" }) }, processor,
  });
  const submit = (at = receivedAt) => handler.handle({
    method: "POST", receivedAt: at, remoteAddress: "127.0.0.1", rawBodyBytes: 100,
    headers: { contentType: "application/json", authorization: "Bearer test" },
    body: { contractVersion: "shortcut-payment.v1", message },
  });
  return { record, balance, submit, memory };
}

describe("[IOS-004][BAL-005][ING-009] 단축어는 지역화폐 거래만 저장한다", () => {
  it.each(["잔액", "거래"])("이전 %s 분기가 일시 실패하면 미완료 분기만 재시도하고 잔액은 저장 없이 종결한다", async failed => {
    const { record, balance, submit } = setup(expense);
    if (failed === "잔액") balance.mockRejectedValueOnce(new Error("일시 장애"));
    else record.mockRejectedValueOnce(new Error("일시 장애"));
    expect(await submit()).toMatchObject({ status: 503, body: { error: { retryable: true } } });
    const success = await submit("2026-12-16T01:00:00+09:00");
    expect(success).toMatchObject({ status: 200, body: { transaction: { kind: "created", transactionId: "expense" } } });
    expect(await submit("2026-12-17T01:00:00+09:00")).toEqual(success);
    expect(record).toHaveBeenCalledTimes(failed === "거래" ? 2 : 1);
    expect(balance).toHaveBeenCalledTimes(failed === "잔액" ? 2 : 1);
    expect(record.mock.calls.at(-1)?.[0].branch).toMatchObject({ localCurrencyType: "gyeonggi", amountInWon: 3500 });
    expect(balance.mock.calls.at(-1)?.[1]).toMatchObject({ localCurrencyType: "gyeonggi", balanceInWon: 96500, observedAt: receivedAt });
  });

  it("미등록 카드의 거래 거절은 잔액 저장 없이 재생한다", async () => {
    const { record, balance, submit } = setup(expense);
    record.mockResolvedValueOnce({ kind: "rejected", code: "CARD_NOT_REGISTERED_FOR_ACTOR" });
    const denied = await submit();
    expect(denied).toMatchObject({ status: 422, body: { error: { code: "CARD_NOT_REGISTERED_FOR_ACTOR", retryable: false } } });
    expect(await submit()).toEqual(denied);
    expect(balance).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledTimes(1);
  });

  it("취소 대상이 없으면 잔액을 갱신하거나 편집 알림을 요청하지 않는다", async () => {
    const { record, balance, submit } = setup(expense.replace("결제 완료", "결제 취소"));
    record.mockResolvedValueOnce({ kind: "notFound", resource: "cancellationTarget" });
    expect(await submit()).toMatchObject({
      status: 200, body: {
        transaction: { kind: "rejected", code: "CANCELLATION_TARGET_NOT_FOUND" },
        notification: { state: "not-requested" },
      },
    });
    expect(balance).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0][0].branch.captureContext?.observationType).toBe("cancellation");
  });

  it.each(["0", "96,500"])("잔액만 온 %s원 알림은 저장이나 결제 상태 변경 없이 재전송에도 204로 응답한다", async amount => {
    const { record, balance, submit, memory } = setup(`[카드알림]\n경기지역화폐\n희망화성지역화폐 총 보유 잔액 ${amount}원`);
    const previous = { status: "active", cardNotificationStatus: "recorded", cardNotificationAt: "2026-12-01T01:00:00Z" };
    memory.seed(credentialPath, previous);
    expect(await submit()).toEqual({ status: 204, body: null });
    expect(await submit()).toEqual({ status: 204, body: null });
    expect(memory.document(credentialPath)).toEqual(previous);
    expect(memory.documentsInCollection("shortcutHttpReceipts")).toMatchObject([
      { value: { status: "completed", result: { kind: "classified" } } },
    ]);
    expect(JSON.stringify(memory.paths().map(path => memory.document(path)))).not.toMatch(/지역화폐|잔액|balanceInWon/);
    expect(balance).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });
});

describe("[IOS-004][PARSE-TOSS-001] 토스 단축어 결제의 원금과 환산액", () => {
  const yen = "[카드알림]\n123 JPY 결제\n토스뱅크 체크카드 | 테스트상점";
  const rate = { provider: "frankfurter-ecb", rateDate: "2026-12-14", rateInWon: 9.1 } as const;

  it("원화 승인은 캐시백을 빼지 않고 취소 대조용 원승인 금액을 전달한다", async () => {
    const { record, submit } = setup("[카드알림]\n토스\n토스뱅크 체크카드 | 테스트상점\n5,000원 결제\n500원 캐시백");
    expect((await submit()).status).toBe(200);
    expect(record.mock.calls[0][0].branch).toMatchObject({
      amountInWon: 5000, captureContext: { approvalAmountInWon: 5000 },
    });
  });

  it("환율 조회에 실패하거나 미래 환율을 받으면 원금으로 등록하지 않고 재시도를 허용한다", async () => {
    const getRateInWon = vi.fn<PaymentExchangeRatePort["getRateInWon"]>()
      .mockRejectedValueOnce(new Error("일시 장애"))
      .mockResolvedValueOnce({ ...rate, rateDate: "2026-12-16" })
      .mockResolvedValue(rate);
    const { record, balance, submit } = setup(yen, { getRateInWon });
    const outage = { status: 503, body: { error: { code: "PAYMENT_INTAKE_TEMPORARILY_UNAVAILABLE", retryable: true } } };
    expect(await submit()).toMatchObject(outage);
    expect(await submit("2026-12-16T01:00:00+09:00")).toMatchObject(outage);
    expect(record).not.toHaveBeenCalled();
    const success = await submit("2026-12-16T01:30:00+09:00");
    expect(success).toMatchObject({ status: 200, body: { transaction: { kind: "created" } } });
    expect(await submit()).toEqual(success);
    expect(getRateInWon).toHaveBeenCalledTimes(3);
    expect(getRateInWon).toHaveBeenLastCalledWith("JPY", "2026-12-15");
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0][0].branch).toMatchObject({
      amountInWon: 1119, captureContext: { originChannel: "ios-shortcut", cardEvidence: { companyLabel: "토스" },
        foreignPayment: { currency: "JPY", amount: 123, ...rate } },
    });
    expect(balance).not.toHaveBeenCalled();
  });

  it("HTTP 완료 기록이 사라진 뒤 환율이 바뀌어도 최초 등록 결과를 재생한다", async () => {
    const getRateInWon = vi.fn<PaymentExchangeRatePort["getRateInWon"]>().mockResolvedValueOnce(rate)
      .mockResolvedValue({ ...rate, rateInWon: 9.9 });
    const { record, memory, submit } = setup(yen, { getRateInWon });
    const success = await submit();
    expect(success.status).toBe(200);
    memory.remove(memory.documentsInCollection("shortcutHttpReceipts")[0].path);
    expect(await submit("2026-12-16T01:00:00+09:00")).toEqual(success);
    expect(record).toHaveBeenCalledTimes(1);
  });
});
