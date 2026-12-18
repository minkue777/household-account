import { afterEach, describe, expect, it, vi } from "vitest";

import { createCaptureBranchSubmissionApplication } from "../../../../src/contexts/payment-capture/android-payment-ingestion/application/captureBranchSubmissionApplication";
import { CaptureMembershipLost } from "../../../../src/contexts/payment-capture/android-payment-ingestion/application/ports/in/captureAuthorizationInputPort";
import type { CaptureBranchEnvelope, CaptureTransactionBranchResult } from "../../../../src/contexts/payment-capture/android-payment-ingestion/public";
import type { CaptureSubmissionReceipt } from "../../../../src/contexts/payment-capture/android-payment-ingestion/application/ports/out/captureSubmissionReceiptPort";
import type { CaptureTransactionGatewayPort } from "../../../../src/contexts/payment-capture/android-payment-ingestion/application/ports/out/captureTransactionGatewayPort";
import { InMemoryCaptureSubmissionReceiptStore } from "../../../support/capture-branch-receipt-fixture";

const compositeEnvelope: CaptureBranchEnvelope = {
  householdId: "household-1",
  rootIdempotencyKey: "composite-1",
  transactionBranch: {
    branchKey: "payment-1",
    merchant: "가맹점",
    amountInWon: 10_000,
    occurredAt: "2026-07-23T10:20:00+09:00",
    accountingDate: "2026-07-23",
    sourceType: "gyeonggi-local-currency",
    parser: { parserId: "local-currency-parser", parserVersion: "1" },
    rawPayloadHash: `sha256:${"1".repeat(64)}`,
  },
  legacyReceipt: { branchId: "balance-1", currencyType: "gyeonggi", balanceInWon: 20_000, observedAt: "2026-07-23T10:20:00+09:00" },
};
const recordedTransaction = {
  kind: "recorded",
  transactionId: "transaction-1",
  editable: true,
  captureLineageId: "lineage-1",
  aggregateVersion: 1,
} as const satisfies CaptureTransactionBranchResult;
function delayed<T>(value: T, milliseconds: number): Promise<T> {
  return new Promise(resolve => setTimeout(() => resolve(value), milliseconds));
}

function compositeSubject() {
  const receipts = new InMemoryCaptureSubmissionReceiptStore();
  const save = vi.spyOn(receipts, "save");
  const recordTransaction = vi.fn<CaptureTransactionGatewayPort["record"]>()
    .mockResolvedValue(recordedTransaction);
  return {
    receipts,
    save,
    recordTransaction,
    subject: createCaptureBranchSubmissionApplication({
      receipts,
      payloads: { fingerprint: () => "fingerprint" },
      transactions: { record: recordTransaction },
    }),
  };
}

afterEach(() => vi.useRealTimers());

describe("Capture branch 최종 receipt 복구", () => {
  it("결제 권한이 사라지면 완료 기록 없이 즉시 거절한다", async () => {
    const { subject, save, recordTransaction } = compositeSubject();
    const denied = new CaptureMembershipLost();
    recordTransaction.mockRejectedValueOnce(denied);
    await expect(subject.submit(compositeEnvelope)).rejects.toBe(denied);
    expect(save).not.toHaveBeenCalled();
  });

  it("원장이 끝날 때까지 기다리고 거래만 한 번 확정한다", async () => {
    vi.useFakeTimers();
    const { subject, save, recordTransaction } = compositeSubject();
    recordTransaction.mockImplementationOnce(() => delayed(recordedTransaction, 100));
    const pending = subject.submit(compositeEnvelope);
    await vi.advanceTimersByTimeAsync(99);
    expect(recordTransaction).toHaveBeenCalledTimes(1);
    expect(save).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({ kind: "accepted", completion: "terminal", transactionResult: recordedTransaction });
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0].transaction).toEqual({ stage: "terminal", downstreamKey: "payment-1", result: recordedTransaction });
    expect(save.mock.calls[0][0]).not.toHaveProperty("balance");
  });

  it("원장 예외는 재시도로 기록하고 같은 ID로 복구한다", async () => {
    const { subject, save, recordTransaction } = compositeSubject();
    recordTransaction.mockImplementationOnce(() => { throw new Error("ledger unavailable"); });
    expect(await subject.submit(compositeEnvelope)).toEqual({
      kind: "accepted", completion: "partial-retryable",
      transactionResult: { kind: "retryable-failure", code: "LEDGER_UNAVAILABLE" },
    });
    expect(save.mock.calls[0][0].transaction.stage).toBe("retryable");
    expect(await subject.submit(compositeEnvelope)).toMatchObject({ completion: "terminal" });
    expect(recordTransaction.mock.calls.map(([input]) => input.downstreamKey)).toEqual(["payment-1", "payment-1"]);
  });

  it("root claim 충돌은 원장을 호출하지 않는다", async () => {
    const { subject, receipts, save, recordTransaction } = compositeSubject();
    vi.spyOn(receipts, "claim").mockResolvedValue({ kind: "conflict", code: "IDEMPOTENCY_PAYLOAD_MISMATCH" });
    expect(await subject.submit(compositeEnvelope)).toEqual({ kind: "conflict", code: "IDEMPOTENCY_PAYLOAD_MISMATCH" });
    expect(recordTransaction).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it("동시 실행이 먼저 저장한 실제 terminal receipt로 응답하고 로컬 재시도 실패를 반환하지 않는다", async () => {
    const { subject, save, recordTransaction } = compositeSubject();
    recordTransaction.mockResolvedValue({ kind: "retryable-failure", code: "LEDGER_UNAVAILABLE" });
    save.mockImplementation(async candidate => {
      expect(candidate.state).toBe("partial-retryable");
      return {
        ...candidate,
        state: "completed",
        transaction: { stage: "terminal", downstreamKey: "payment-1", result: recordedTransaction },
      };
    });
    expect(await subject.submit(compositeEnvelope)).toMatchObject({
      kind: "accepted",
      completion: "terminal",
      transactionResult: recordedTransaction,
    });
  });

  it("거래가 끝나도 root commit 전에 성공 응답하지 않으며 저장 실패는 전파하고 원래 key로 복구한다", async () => {
    vi.useFakeTimers();
    const { subject, save, recordTransaction } = compositeSubject();
    save.mockImplementationOnce(async () => {
      await delayed(undefined, 100);
      throw new Error("root commit unavailable");
    });
    let finished = false;
    const pending = subject.submit(compositeEnvelope).finally(() => { finished = true; });
    const rejection = expect(pending).rejects.toThrow("root commit unavailable");
    await vi.advanceTimersByTimeAsync(0);
    expect(save).toHaveBeenCalledTimes(1);
    expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    await rejection;
    expect(await subject.submit(compositeEnvelope)).toMatchObject({ completion: "terminal" });
    expect(recordTransaction.mock.calls.map(([command]) => command.downstreamKey)).toEqual(["payment-1", "payment-1"]);
    expect(save).toHaveBeenCalledTimes(2);
  });

  it("일반 Android 승인은 ledger의 원자 receipt만 사용하고 중복 root receipt I/O를 생략한다", async () => {
    const envelope: CaptureBranchEnvelope = {
      rootIdempotencyKey: "android-approval-1",
      householdId: "household-1",
      captureEnvelopeIdentity: {
        contractVersion: "capture-envelope.v1",
        observationId: "observation-1",
        originChannel: "android-notification",
        sourceIdentity: "android-source",
        observedAt: "2026-07-23T10:20:00+09:00",
        parserId: "kb-parser",
        parserVersion: "1",
        rawPayloadHash: `sha256:${"1".repeat(64)}`,
      },
      transactionBranch: {
        branchKey: "payment-1",
        merchant: "가맹점",
        amountInWon: 10_000,
        occurredAt: "2026-07-23T10:20:00+09:00",
        accountingDate: "2026-07-23",
        sourceType: "kb-card",
        parser: { parserId: "kb-parser", parserVersion: "1" },
        rawPayloadHash: `sha256:${"1".repeat(64)}`,
        captureContext: {
          observationId: "observation-1",
          observationType: "approval",
          originChannel: "android-notification",
          creatorMemberId: "member-1",
          cardEvidence: { companyLabel: "국민", maskedToken: "1234" },
        },
      },
    };
    let receiptIo = 0;
    let receivedDownstreamKey = "";
    const subject = createCaptureBranchSubmissionApplication({
      receipts: {
        claim: async () => {
          receiptIo += 1;
          throw new Error("Android 승인 hot path에서 root receipt를 읽으면 안 됩니다.");
        },
        save: async (receipt) => {
          receiptIo += 1;
          return receipt;
        },
      },
      payloads: { fingerprint: () => "unused" },
      transactions: {
        record: async (command) => {
          receivedDownstreamKey = command.downstreamKey;
          return {
            kind: "recorded",
            transactionId: "transaction-1",
            editable: true,
            captureLineageId: "lineage-1",
            aggregateVersion: 1,
          };
        },
      },
    });

    expect(await subject.submit(envelope)).toMatchObject({
      kind: "accepted",
      completion: "terminal",
      transactionResult: { kind: "recorded", transactionId: "transaction-1" },
    });
    expect(receivedDownstreamKey).toBe("android-approval-1");
    expect(receiptIo).toBe(0);
  });

  it("구버전 실행이 모든 branch를 terminal로 남기고 종료됐으면 downstream 재호출 없이 completed로 복구한다", async () => {
    const envelope: CaptureBranchEnvelope = {
      rootIdempotencyKey: "legacy-processing-receipt",
      householdId: "household-1",
      transactionBranch: {
        branchKey: "payment-1",
        merchant: "가맹점",
        amountInWon: 10_000,
        occurredAt: "2026-07-23T10:20:00+09:00",
        accountingDate: "2026-07-23",
        sourceType: "kb-card",
        parser: { parserId: "kb-parser", parserVersion: "1" },
        rawPayloadHash: `sha256:${"1".repeat(64)}`,
      },
    };
    const legacyReceipt: CaptureSubmissionReceipt = {
      householdId: "household-1",
      rootIdempotencyKey: "legacy-processing-receipt",
      payloadFingerprint: "fingerprint",
      state: "processing",
      transaction: {
        stage: "terminal",
        downstreamKey: "payment-1",
        result: {
          kind: "recorded",
          transactionId: "transaction-1",
          editable: true,
          captureLineageId: "lineage-1",
          aggregateVersion: 1,
        },
      },
    };
    const saved: CaptureSubmissionReceipt[] = [];
    let transactionAttempts = 0;
    const subject = createCaptureBranchSubmissionApplication({
      receipts: {
        claim: async () => ({ kind: "existing", receipt: legacyReceipt }),
        save: async (receipt) => {
          saved.push(receipt);
          return receipt;
        },
      },
      payloads: { fingerprint: () => "fingerprint" },
      transactions: {
        record: async () => {
          transactionAttempts += 1;
          throw new Error("terminal branch는 재호출하면 안 됩니다.");
        },
      },
    });

    const result = await subject.submit(envelope);

    expect(result).toEqual({
      kind: "accepted",
      completion: "terminal",
      transactionResult: {
        kind: "recorded",
        transactionId: "transaction-1",
        editable: true,
        captureLineageId: "lineage-1",
        aggregateVersion: 1,
      },
    });
    expect(transactionAttempts).toBe(0);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ state: "completed" });
  });
});
