import type { DocumentSnapshot, Firestore, Transaction } from "firebase-admin/firestore";
import { branchEnvelope } from "../../../contexts/payment-capture/android-payment-ingestion/application/captureSubmissionApplication";
import { createCaptureTransactionGatewayApplication } from "../../../contexts/payment-capture/android-payment-ingestion/application/captureTransactionGatewayApplication";
import type { CaptureSubmissionCommand } from "../../../contexts/payment-capture/android-payment-ingestion/public";
import { enableCaptureWrites } from "../privacy/deviceCaptureFields";
import { captureCardRecipient, prepareCaptureApproval, recordedEventId, writeCaptureApproval } from "./firebaseCaptureApproval";
import { readPublicCaptureConfiguration } from "./firebaseCaptureConfigurationQuery";
import { captureLedgerReceipt } from "./firebaseCaptureLedgerPersistence";

export interface ImmediateApproval {
  readonly eventId: string;
  readonly transactionId: string;
  readonly forwardToFamily: boolean;
  readonly preview: { merchantName: string; amountInWon: number };
}

// 설정·승인키·영수증을 수신함과 같은 트랜잭션에서 읽습니다. 과거 거래를 열어야
// 하거나 분류를 확정할 수 없으면 원장을 건드리지 않고 기존 기기 처리로 넘깁니다.
export async function recordDeviceApproval(
  db: Firestore, transaction: Transaction, command: CaptureSubmissionCommand, claim: DocumentSnapshot,
  membershipGeneration: string, publicKey: string,
): Promise<ImmediateApproval | "conflict" | undefined> {
  const { householdId, actingMemberId } = command.actor;
  if (!householdId || !actingMemberId || claim.exists || command.envelope.paymentObservation?.observationType !== "approval") return;
  const { transactionBranch: branch, balanceBranch } = branchEnvelope(command, householdId, actingMemberId);
  if (!branch) return;
  const config = await readPublicCaptureConfiguration(transaction, db, householdId);
  if (!config) return;
  const downstreamKey = command.envelope.originChannel === "android-notification" && !balanceBranch
    ? command.rootIdempotencyKey : branch.branchKey;
  let forwardToFamily = false;
  const gateway = createCaptureTransactionGatewayApplication({
    configuration: { load: async () => ({ kind: "available", value: config }) },
    ledger: {
      async cancel() { throw new Error("DEVICE_APPROVAL_REQUIRED"); },
      async recordApproval(approval) {
        const write = prepareCaptureApproval(db, approval);
        if (write.dedup.path !== claim.ref.path) throw new Error("DEVICE_APPROVAL_MISMATCH");
        const receipt = captureLedgerReceipt(db, write);
        const [existing, preferences] = await transaction.getAll(receipt.reference, ...write.preferenceRefs,
          { fieldMask: ["householdId", "status", "androidCardRecipients"] });
        if (existing.exists) return { kind: "rejected", code: "IDEMPOTENCY_PAYLOAD_MISMATCH" };
        forwardToFamily = captureCardRecipient(write, preferences) !== undefined;
        enableCaptureWrites(transaction, householdId, publicKey);
        const result = writeCaptureApproval(transaction, write, claim, preferences);
        if (result.kind !== "recorded") throw new Error("DEVICE_APPROVAL_MISMATCH");
        receipt.save(transaction, result, membershipGeneration);
        return result;
      },
    },
  });
  const result = await gateway.record({ householdId, downstreamKey, branch });
  if (result.kind === "rejected" && result.code === "IDEMPOTENCY_PAYLOAD_MISMATCH") return "conflict";
  if (result.kind !== "recorded") return;
  if (!result.quickEditSnapshot) throw new Error("DEVICE_APPROVAL_MISMATCH");
  return {
    eventId: recordedEventId(householdId, downstreamKey),
    transactionId: result.transactionId,
    forwardToFamily,
    preview: { merchantName: result.quickEditSnapshot.merchant, amountInWon: result.quickEditSnapshot.amountInWon },
  };
}
