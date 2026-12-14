import type * as firestore from "firebase-admin/firestore";
import { FieldValue } from "firebase-admin/firestore";

import type {
  CaptureApprovalPersistenceCommand,
  CaptureCancellationPersistenceCommand,
  CaptureLedgerPersistencePort,
} from "../../../contexts/payment-capture/android-payment-ingestion/application/ports/out/captureLedgerPersistencePort";
import type { CaptureTransactionBranchResult } from "../../../contexts/payment-capture/android-payment-ingestion/application/ports/in/captureBranchSubmissionInputPort";
import { CaptureMembershipLost } from "../../../contexts/payment-capture/android-payment-ingestion/application/ports/in/captureAuthorizationInputPort";
import type { FirebaseCaptureWriteAccess } from "./firebaseCaptureMembershipResolver";
import { firestoreTtlAfter } from "../shared/firestoreTtl";
import { branchPayloadFingerprint, commandReceiptId, legacyBranchPayloadFingerprint } from "./captureLedgerIdentity";
import { prepareCaptureApproval, writeCaptureApproval } from "./firebaseCaptureApproval";
import { writeCaptureCancellation } from "./firebaseCaptureCancellation";

const RECEIPT_CONTEXT = "payment-capture-ledger";

type CaptureWrite =
  | ReturnType<typeof prepareCaptureApproval>
  | { kind: "cancellation"; command: CaptureCancellationPersistenceCommand };

function terminalResult(
  snapshot: firestore.DocumentSnapshot,
  payloadFingerprint: string,
  command: CaptureWrite["command"],
): CaptureTransactionBranchResult | undefined {
  if (!snapshot.exists) return undefined;
  const data = snapshot.data();
  if (data?.payloadFingerprint !== payloadFingerprint &&
      data?.payloadFingerprint !== legacyBranchPayloadFingerprint(command)) {
    return { kind: "rejected", code: "IDEMPOTENCY_PAYLOAD_MISMATCH" };
  }
  return data?.result as CaptureTransactionBranchResult | undefined;
}

export class FirebaseCaptureLedgerPersistence
  implements CaptureLedgerPersistencePort
{
  constructor(
    private readonly database: firestore.Firestore,
    private readonly access?: FirebaseCaptureWriteAccess,
  ) {}

  async recordApproval(
    command: CaptureApprovalPersistenceCommand,
  ): Promise<CaptureTransactionBranchResult> {
    return this.commit(prepareCaptureApproval(this.database, command));
  }

  async cancel(
    command: CaptureCancellationPersistenceCommand,
  ): Promise<CaptureTransactionBranchResult> {
    return this.commit({ kind: "cancellation", command });
  }

  private async commit(write: CaptureWrite): Promise<CaptureTransactionBranchResult> {
    const { command } = write;
    const { householdId, downstreamKey } = command;
    const receipt = this.database.collection("commandReceipts").doc(RECEIPT_CONTEXT)
      .collection("receipts").doc(commandReceiptId(householdId, downstreamKey));
    const payloadFingerprint = branchPayloadFingerprint(command);
    const terminalAt = write.kind === "approval"
      ? write.command.branch.occurredAt
      : write.command.branch.observedAt;
    const reads = write.kind === "approval" ? [write.dedup, ...write.preferenceRefs] : [];
    try {
      return await this.database.runTransaction(async (transaction) => {
        const [receiptSnapshot, claim, preferences] = this.access
          ? await this.access.read(transaction, receipt, ...reads)
          : reads.length === 0
            ? [await transaction.get(receipt)]
            : await transaction.getAll(receipt, ...reads);
        const replay = terminalResult(receiptSnapshot, payloadFingerprint, command);
        if (replay !== undefined) return replay;

        const result = write.kind === "approval"
          ? writeCaptureApproval(transaction, write, claim, preferences)
          : await writeCaptureCancellation(this.database, transaction, write.command, receipt.id);
        // 복원이 불가능한 취소는 원장을 변경하지 않고, 완료 기록도 남기지 않습니다.
        if (result.kind === "rejected" || result.kind === "retryable-failure") return result;
        transaction.create(receipt, {
          householdId,
          downstreamKey,
          result,
          payloadFingerprint,
          ...(this.access ? { membershipGeneration: this.access.membershipGeneration } : {}),
          status: "completed",
          terminalAt,
          expiresAt: firestoreTtlAfter(terminalAt),
          schemaVersion: 1,
          createdAt: FieldValue.serverTimestamp(),
        });
        return result;
      });
    } catch (error) {
      if (error instanceof CaptureMembershipLost) throw error;
      return { kind: "retryable-failure", code: "LEDGER_UNAVAILABLE" };
    }
  }
}
