import type { DocumentSnapshot, Firestore, Transaction } from "firebase-admin/firestore";
import { branchEnvelope } from "../../../contexts/payment-capture/android-payment-ingestion/application/captureSubmissionApplication";
import { createCaptureTransactionGatewayApplication } from "../../../contexts/payment-capture/android-payment-ingestion/application/captureTransactionGatewayApplication";
import type { CaptureSubmissionCommand } from "../../../contexts/payment-capture/android-payment-ingestion/public";
import { enableCaptureWrites } from "../privacy/deviceCaptureFields";
import { nativeQuickEditResult, type NativeQuickEditResult } from "./deviceQuickEdits";
import { captureCardRecipient, prepareCaptureApproval, recordedEventId, writeCaptureApproval } from "./firebaseCaptureApproval";
import { readPublicCaptureConfiguration } from "./firebaseCaptureConfigurationQuery";
import { captureLedgerReceipt } from "./firebaseCaptureLedgerPersistence";

export interface ImmediateApproval {
  readonly eventId: string;
  readonly transactionId: string;
  readonly forwardToFamily: boolean;
  readonly preview: { merchantName: string; amountInWon: number };
  readonly quickEdit?: NativeQuickEditResult;
}

// 발신 권한, 분류, 중복 판정과 원장 저장을 한 트랜잭션에서 처리합니다.
export async function recordDeviceApproval(
  db: Firestore, transaction: Transaction, command: CaptureSubmissionCommand, claim: DocumentSnapshot,
  ledgerReceipt: DocumentSnapshot, membershipGeneration: string, publicKey: string,
  deviceReceipt: { messageId: string; fingerprint: string },
  nativeToken?: string,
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
        if (receipt.reference.path !== ledgerReceipt.ref.path) throw new Error("DEVICE_APPROVAL_MISMATCH");
        if (ledgerReceipt.exists) return { kind: "rejected", code: "IDEMPOTENCY_PAYLOAD_MISMATCH" };
        const [preferences] = write.preferenceRefs.length ? await transaction.getAll(...write.preferenceRefs,
          { fieldMask: ["androidCardRecipients"] }) : [];
        forwardToFamily = captureCardRecipient(write, preferences) !== undefined;
        enableCaptureWrites(transaction, householdId, publicKey, nativeToken ? {
          token: nativeToken, uid: command.actor.principalId, memberId: actingMemberId,
          membershipGeneration, transactionId: write.ids.transactionId,
        } : undefined);
        const result = writeCaptureApproval(transaction, write, claim, preferences,
          forwardToFamily || command.envelope.originChannel === "ios-shortcut");
        if (result.kind !== "recorded") throw new Error("DEVICE_APPROVAL_MISMATCH");
        receipt.save(transaction, result, membershipGeneration, deviceReceipt);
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
    ...(nativeToken ? { quickEdit: nativeQuickEditResult(result.captureLineageId, result.quickEditSnapshot, config.categoryOptions) } : {}),
  };
}
