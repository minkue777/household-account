import { createHash } from "node:crypto";
import { branchEnvelope } from "../../../contexts/payment-capture/android-payment-ingestion/application/captureSubmissionApplication";
import type { CaptureSubmissionCommand } from "../../../contexts/payment-capture/android-payment-ingestion/public";

import type {
  CaptureApprovalPersistenceCommand,
  CaptureCancellationPersistenceCommand,
} from "../../../contexts/payment-capture/android-payment-ingestion/application/ports/out/captureLedgerPersistencePort";
import { normalizeCancellationMerchant } from "../../../contexts/payment-capture/android-payment-ingestion/domain/value-objects/cancellationEvidence";
import { verifiedRawCaptureFingerprint } from "../../crypto/payment-capture/verifiedRawCaptureFingerprint";

export const FINGERPRINT_VERSION = 1;

export function hash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function commandReceiptId(householdId: string, downstreamKey: string): string {
  return hash(`${householdId}\u0000${downstreamKey}`);
}

export function incomingApprovalFingerprint(command: CaptureSubmissionCommand): string | undefined {
  if (command.envelope.paymentObservation?.observationType !== "approval") return;
  const { householdId, actingMemberId } = command.actor;
  if (!householdId || !actingMemberId) throw new Error("DEVICE_INBOX_INVALID");
  const branch = branchEnvelope(command, householdId, actingMemberId).transactionBranch!;
  return approvalFingerprint({ householdId, branch: {
    occurredAt: branch.occurredAt, accountingDate: branch.accountingDate, originalMerchant: branch.merchant,
    amountInWon: branch.amountInWon, foreignPayment: command.foreignPayment,
  } });
}

export function approvalFingerprint(command: {
  householdId: string;
  branch: Pick<CaptureApprovalPersistenceCommand["branch"],
    "occurredAt" | "accountingDate" | "amountInWon" | "foreignPayment" | "originalMerchant">;
}): string {
  const localTime = command.branch.occurredAt.slice(11, 16);
  const canonical = JSON.stringify([
    `payment-fingerprint.v${FINGERPRINT_VERSION}`,
    command.householdId,
    command.branch.accountingDate,
    localTime,
    command.branch.foreignPayment === undefined ? command.branch.amountInWon
      : [command.branch.foreignPayment.currency, command.branch.foreignPayment.amount],
    normalizeCancellationMerchant(command.branch.originalMerchant),
  ]);
  return hash(canonical);
}

export function deterministicIds(householdId: string, fingerprintHash: string) {
  const identity = hash(`${householdId}\u0000${fingerprintHash}`);
  return {
    transactionId: `capture-${identity.slice(0, 48)}`,
    captureId: `capture-record-${identity.slice(0, 40)}`,
    captureLineageId: `capture-lineage-${identity.slice(0, 40)}`,
  };
}

export function legacyBranchPayloadFingerprint(
  command: CaptureApprovalPersistenceCommand | CaptureCancellationPersistenceCommand,
): string {
  // 원문 hash가 이미 결박한 서버 파생 증거는 기존 receipt의 identity를 바꾸지 않습니다.
  // 배포 전 Ledger commit 후 응답을 잃은 요청도 같은 결과를 재생해야 합니다.
  const branch = { ...command.branch };
  if ("approvalAmountInWon" in branch) delete branch.approvalAmountInWon;
  delete branch.verifiedRawPayloadHash;
  return `sha256:${hash(JSON.stringify({ ...command, branch }))}`;
}

export function branchPayloadFingerprint(
  command: CaptureApprovalPersistenceCommand | CaptureCancellationPersistenceCommand,
): string {
  const branch = command.branch;
  if (branch.verifiedRawPayloadHash !== undefined) {
    return verifiedRawCaptureFingerprint({ householdId: command.householdId,
      idempotencyKey: command.downstreamKey, creatorMemberId: branch.creatorMemberId,
      payloadHash: branch.verifiedRawPayloadHash });
  }
  // A public typed envelope's rawPayloadHash is caller supplied. Bind its original parsed
  // facts explicitly; configuration enrichment is not part of the submitted input.
  const approval = "occurredAt" in branch;
  const identity = [command.householdId, command.downstreamKey, approval ? "approval" : "cancellation",
    branch.observationId, branch.creatorMemberId, branch.sourceType,
    branch.parser.parserId, branch.parser.parserVersion, branch.rawPayloadHash,
    branch.amountInWon, branch.originalMerchant ?? branch.merchant,
    approval ? branch.originChannel : null,
    approval ? branch.occurredAt : branch.observedAt,
    approval ? branch.accountingDate : branch.cancellationDate,
    branch.cardEvidence?.companyLabel ?? null, branch.cardEvidence?.maskedToken ?? null,
    "localCurrencyType" in branch ? branch.localCurrencyType ?? null : null,
  ];
  return `capture-input.v2:${hash(JSON.stringify(identity))}`;
}
