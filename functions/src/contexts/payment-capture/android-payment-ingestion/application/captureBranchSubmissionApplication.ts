import { CaptureMembershipLost } from "./ports/in/captureAuthorizationInputPort";
import type {
  CaptureBranchEnvelope,
  CaptureBranchSubmissionInputPort,
  CaptureBranchSubmissionOutcome,
  CaptureTransactionBranchResult,
} from "./ports/in/captureBranchSubmissionInputPort";
import type {
  CapturePayloadFingerprintPort,
  CaptureReceiptBranch,
  CaptureSubmissionReceiptPort,
} from "./ports/out/captureSubmissionReceiptPort";
import type { CaptureTransactionGatewayPort } from "./ports/out/captureTransactionGatewayPort";

export interface CaptureBranchSubmissionDependencies {
  readonly receipts: CaptureSubmissionReceiptPort;
  readonly payloads: CapturePayloadFingerprintPort;
  readonly transactions: CaptureTransactionGatewayPort;
}

class DefaultCaptureBranchSubmissionApplication
  implements CaptureBranchSubmissionInputPort
{
  constructor(private readonly dependencies: CaptureBranchSubmissionDependencies) {}

  async submit(
    envelope: CaptureBranchEnvelope,
  ): Promise<CaptureBranchSubmissionOutcome> {
    const transactionBranch = envelope.transactionBranch;
    const isAndroidApprovalOnly =
      transactionBranch?.captureContext?.originChannel ===
        "android-notification" &&
      transactionBranch.captureContext.observationType === "approval" &&
      envelope.legacyReceipt === undefined;

    if (isAndroidApprovalOnly) {
      // 일반 Android 승인은 ledger가 거래·dedup·outbox·멱등 receipt를 하나의
      // Firestore transaction으로 확정합니다. 같은 의미의 root receipt를 앞뒤로
      // 한 번씩 더 쓰면 Quick Edit 표시만 늦어지므로 이 hot path에서는 생략합니다.
      const transactionResult = await this.dependencies.transactions.record({
        householdId: envelope.householdId,
        downstreamKey: envelope.rootIdempotencyKey,
        branch: transactionBranch,
      });
      if (
        transactionResult.kind === "rejected" &&
        transactionResult.code === "IDEMPOTENCY_PAYLOAD_MISMATCH"
      ) {
        return {
          kind: "conflict",
          code: "IDEMPOTENCY_PAYLOAD_MISMATCH",
        };
      }
      return {
        kind: "accepted",
        completion: transactionResult.kind === "retryable-failure"
          ? "partial-retryable"
          : "terminal",
        transactionResult,
      };
    }

    const claim = await this.dependencies.receipts.claim({
      envelope,
      payloadFingerprint: this.dependencies.payloads.fingerprint(envelope),
    });
    if (claim.kind === "conflict") return claim;

    // 구버전의 거래가 이미 완료됐다면 저장된 결과만 돌려주고 미완료 영수증을 닫습니다.
    const transaction = await this.completeTransaction(envelope, claim.receipt.transaction);
    const state = transaction.stage === "retryable" ? "partial-retryable" : "completed";
    const saved = transaction === claim.receipt.transaction && state === claim.receipt.state
      ? claim.receipt
      : await this.dependencies.receipts.save({ ...claim.receipt, transaction, state });
    return {
      kind: "accepted",
      completion: saved.transaction.stage === "retryable" ? "partial-retryable" : "terminal",
      ...("result" in saved.transaction ? { transactionResult: saved.transaction.result } : {}),
    };
  }

  private async completeTransaction(
    envelope: CaptureBranchEnvelope,
    current: CaptureReceiptBranch<CaptureTransactionBranchResult>,
  ): Promise<CaptureReceiptBranch<CaptureTransactionBranchResult>> {
    if (
      envelope.transactionBranch === undefined ||
      current.stage === "absent" ||
      current.stage === "terminal"
    ) return current;

    let result: CaptureTransactionBranchResult;
    try {
      result = await this.dependencies.transactions.record({
        householdId: envelope.householdId,
        downstreamKey: current.downstreamKey,
        branch: envelope.transactionBranch,
      });
    } catch (error) {
      if (error instanceof CaptureMembershipLost) throw error;
      result = { kind: "retryable-failure", code: "LEDGER_UNAVAILABLE" };
    }
    return {
      stage: result.kind === "retryable-failure" ? "retryable" : "terminal",
      downstreamKey: current.downstreamKey,
      result,
    };
  }
}

export function createCaptureBranchSubmissionApplication(
  dependencies: CaptureBranchSubmissionDependencies,
): CaptureBranchSubmissionInputPort {
  return new DefaultCaptureBranchSubmissionApplication(dependencies);
}
