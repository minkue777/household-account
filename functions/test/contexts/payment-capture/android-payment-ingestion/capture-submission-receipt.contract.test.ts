import { describe, expect, it, vi } from "vitest";
import { createCaptureSubmissionApplication } from "../../../../src/contexts/payment-capture/android-payment-ingestion/application/captureSubmissionApplication";
import { createCaptureBranchSubmissionApplication } from "../../../../src/contexts/payment-capture/android-payment-ingestion/application/captureBranchSubmissionApplication";
import type { CaptureTransactionGatewayPort } from "../../../../src/contexts/payment-capture/android-payment-ingestion/application/ports/out/captureTransactionGatewayPort";
import { Sha256CapturePayloadFingerprint } from "../../../../src/adapters/firebase/payment-capture/firebaseCaptureSubmissionReceiptStore";
import { InMemoryCaptureSubmissionReceiptStore } from "../../../support/capture-branch-receipt-fixture";
import { paymentCommand } from "../../../support/capture-submission-command";
import { combinedEnvelope } from "../../../support/capture-branch-envelopes";

function setup() {
  const receipts = new InMemoryCaptureSubmissionReceiptStore();
  // These are downstream responses, not a second ledger or balance implementation.
  const transaction = vi.fn<CaptureTransactionGatewayPort['record']>().mockResolvedValue({ kind: 'recorded', transactionId: 'transaction', captureLineageId: 'lineage', editable: true, aggregateVersion: 1 });
  const branches = createCaptureBranchSubmissionApplication({ receipts, payloads: new Sha256CapturePayloadFingerprint(), transactions: { record: transaction } });
  return { receipts, transaction, branches, application: createCaptureSubmissionApplication({ branches }) };
}

describe('실제 Capture 조율과 downstream 호출 계약', () => {
  it('[T-ING-AUTH-001][ING-SAVE-001] 권한 없는 제출은 receipt나 downstream을 호출하지 않는다', async () => {
    const subject = setup();
    const command = paymentCommand({ rootIdempotencyKey: 'forbidden', originChannel: 'android-notification' });
    expect(await subject.application.submit({ ...command, actor: { ...command.actor, capabilities: [] } })).toEqual({ kind: 'Forbidden', code: 'CAPABILITY_REQUIRED' });
    expect(subject.receipts.list()).toEqual([]);
    expect(subject.transaction).not.toHaveBeenCalled();
  });

  it('Android payment-only는 Ledger의 원자 receipt에 위임하고 외부 receipt를 중복 저장하지 않는다', async () => {
    const subject = setup();
    const command = paymentCommand({ rootIdempotencyKey: 'single', originChannel: 'android-notification' });
    expect(await subject.application.submit(command)).toMatchObject({ kind: 'success', value: { transactionResult: { kind: 'created', transactionId: 'transaction' } } });
    expect(subject.transaction).toHaveBeenCalledTimes(1);
    expect(subject.transaction.mock.calls[0][0]).toMatchObject({ householdId: 'household-1', branch: { amountInWon: 12000, merchant: '가맹점 A' } });
    expect(subject.receipts.list()).toEqual([]);
    expect(subject.receipts.saveCount()).toBe(0);
  });

  it('[T-BAL-008][T-ING-BAL-001][BAL-005] 구버전의 잔액 단독 재시도는 권한 검사 후 원장이나 영수증을 남기지 않는다', async () => {
    const subject = setup();
    const command = paymentCommand({ rootIdempotencyKey: 'legacy', originChannel: 'android-notification', balance: combinedEnvelope.legacyReceipt });
    const { paymentObservation: _payment, ...envelope } = command.envelope;
    const first = await subject.application.submit({ ...command, envelope });
    expect(first).toMatchObject({ kind: 'success', value: {
      completion: 'terminal', balanceResult: { kind: 'rejected', code: 'BALANCE_TRACKING_DISABLED' },
    } });
    expect(await subject.application.submit({ ...command, envelope })).toEqual(first);
    expect(await subject.application.submit({ ...command, envelope, actor: { ...command.actor, capabilities: [] } }))
      .toEqual({ kind: 'Forbidden', code: 'CAPABILITY_REQUIRED' });
    expect(subject.transaction).not.toHaveBeenCalled();
    expect(subject.receipts.list()).toEqual([]);
  });

  it('[T-BAL-008][T-ING-BAL-001][BAL-005] 거래가 거부되어도 잔액을 저장하지 않고 최초 결과를 재생한다', async () => {
    const subject = setup();
    subject.transaction.mockResolvedValue({ kind: 'rejected', code: 'CARD_NOT_REGISTERED_FOR_ACTOR' });
    const first = await subject.branches.submit(combinedEnvelope);
    expect(subject.receipts.list()[0]).toMatchObject({ state: 'completed', transaction: { stage: 'terminal', result: { kind: 'rejected' } } });
    expect(subject.receipts.list()[0]).not.toHaveProperty('balance');
    expect(await subject.branches.submit(combinedEnvelope)).toEqual(first);
    expect(subject.transaction).toHaveBeenCalledTimes(1);
  });

  it('[T-IOS-001][T-BAL-008][T-ING-BAL-001][ING-009] 원장 장애 후 같은 입력만 원래 키로 재시도한다', async () => {
    const subject = setup();
    subject.transaction.mockResolvedValueOnce({ kind: 'retryable-failure', code: 'LEDGER_UNAVAILABLE' });
    await subject.branches.submit(combinedEnvelope);
    const before = subject.receipts.list()[0];
    expect(before.state).toBe('partial-retryable');
    expect(before.transaction.stage).toBe('retryable');
    expect(await subject.branches.submit({ ...combinedEnvelope, legacyReceipt: { ...combinedEnvelope.legacyReceipt, balanceInWon: 1 } }))
      .toEqual({ kind: 'conflict', code: 'IDEMPOTENCY_PAYLOAD_MISMATCH' });
    expect(await subject.branches.submit({ ...combinedEnvelope, transactionBranch: { ...combinedEnvelope.transactionBranch, amountInWon: 99999 } })).toEqual({ kind: 'conflict', code: 'IDEMPOTENCY_PAYLOAD_MISMATCH' });
    expect(subject.receipts.list()).toEqual([before]);
    expect(subject.transaction).toHaveBeenCalledTimes(1);
    const completed = await subject.branches.submit(combinedEnvelope);
    expect(subject.receipts.list()[0]).toMatchObject({ state: 'completed', transaction: { stage: 'terminal' } });
    expect(subject.transaction.mock.calls[1]).toEqual(subject.transaction.mock.calls[0]);
    expect(await subject.branches.submit(combinedEnvelope)).toEqual(completed);
    expect(subject.transaction).toHaveBeenCalledTimes(2);
  });
});
