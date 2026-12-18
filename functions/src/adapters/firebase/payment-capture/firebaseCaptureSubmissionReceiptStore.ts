import { createHash } from "node:crypto";

import type * as firestore from "firebase-admin/firestore";
import { FieldValue } from "firebase-admin/firestore";

import type { CaptureBranchEnvelope } from "../../../contexts/payment-capture/android-payment-ingestion/application/ports/in/captureBranchSubmissionInputPort";
import type {
  CapturePayloadFingerprintPort,
  CaptureReceiptBranch,
  CaptureReceiptClaimResult,
  CaptureSubmissionReceipt,
  CaptureSubmissionReceiptPort,
} from "../../../contexts/payment-capture/android-payment-ingestion/application/ports/out/captureSubmissionReceiptPort";
import { firestoreTtlAfter } from "../shared/firestoreTtl";
import { verifiedRawCaptureFingerprint } from "../../crypto/payment-capture/verifiedRawCaptureFingerprint";
import type { FirebaseCaptureWriteAccess } from "./firebaseCaptureMembershipResolver";

function hash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function receiptId(householdId: string, rootIdempotencyKey: string): string {
  return hash(`${householdId}\u0000${rootIdempotencyKey}`);
}

function terminalExpiry(now: string) {
  return firestoreTtlAfter(now);
}

function alreadyExists(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as {
    readonly code?: unknown;
    readonly message?: unknown;
  };
  return (
    candidate.code === 6 ||
    candidate.code === "6" ||
    candidate.code === "already-exists" ||
    (typeof candidate.message === "string" &&
      candidate.message.includes("ALREADY_EXISTS"))
  );
}

function canonicalEnvelope(envelope: CaptureBranchEnvelope): unknown {
  // approvalAmountInWon은 원문 hash에서 재현되는 서버 파생 증거입니다.
  // 이를 추가해도 배포 전 receipt와 동일한 입력 identity를 유지합니다.
  const transaction = envelope.transactionBranch;
  const context = transaction?.captureContext;
  const suffix = envelope.legacyReceipt;
  const legacy = typeof suffix === "string" ? {
    branchId: transaction?.branchKey.replace(/payment$/u, "balance"),
    currencyType: transaction?.localCurrencyType,
    balanceInWon: Number(suffix.replace(/,/gu, "")),
    observedAt: envelope.captureEnvelopeIdentity?.observedAt,
  } : suffix;
  return [
    envelope.householdId,
    envelope.rootIdempotencyKey,
    envelope.captureEnvelopeIdentity ?? null,
    transaction === undefined
      ? null
      : [
          transaction.branchKey,
          transaction.merchant,
          transaction.amountInWon,
          transaction.occurredAt,
          transaction.accountingDate,
          transaction.sourceType,
          transaction.parser.parserId,
          transaction.parser.parserVersion,
          transaction.rawPayloadHash,
          transaction.localCurrencyType ?? null,
          context === undefined
            ? null
            : [
                context.observationId,
                context.observationType,
                context.originChannel,
                context.creatorMemberId,
                context.cardEvidence?.companyLabel ?? null,
                context.cardEvidence?.maskedToken ?? null,
                ...(context.paymentKind === undefined
                  ? []
                  : [context.paymentKind]),
                ...(context.billDueDate === undefined
                  ? []
                  : [context.billDueDate]),
              ],
        ],
    // v1 복합 요청은 원문 해시가 아니라 이 필드 순서로도 지문이 발급됐습니다.
    legacy && transaction ? {
      branchKey: legacy.branchId,
      observation: {
        contractVersion: "balance-observation.v1",
        observationId: legacy.branchId,
        localCurrencyType: legacy.currencyType,
        balanceInWon: legacy.balanceInWon,
        observedAt: legacy.observedAt,
        sourceType: transaction.sourceType,
        parser: transaction.parser,
        rawPayloadHash: transaction.rawPayloadHash,
      },
    } : null,
  ];
}

export class Sha256CapturePayloadFingerprint
  implements CapturePayloadFingerprintPort
{
  fingerprint(envelope: CaptureBranchEnvelope): string {
    if (envelope.verifiedRawInput !== undefined) return verifiedRawCaptureFingerprint({
      householdId: envelope.householdId, idempotencyKey: envelope.rootIdempotencyKey,
      ...envelope.verifiedRawInput,
    });
    return `sha256:${hash(JSON.stringify(canonicalEnvelope(envelope)))}`;
  }
}

function fromData(
  data: FirebaseFirestore.DocumentData,
): CaptureSubmissionReceipt {
  return {
    householdId: data.householdId as string,
    rootIdempotencyKey: data.rootIdempotencyKey as string,
    payloadFingerprint: data.payloadFingerprint as string,
    state: data.state as CaptureSubmissionReceipt["state"],
    transaction: data.transaction as CaptureSubmissionReceipt["transaction"],
  };
}

function branchRank(branch: CaptureReceiptBranch<unknown>): number {
  switch (branch.stage) {
    case "absent":
      return 0;
    case "pending":
      return 1;
    case "retryable":
      return 2;
    case "terminal":
      return 3;
  }
}

function advancedBranch<TResult>(
  current: CaptureReceiptBranch<TResult>,
  next: CaptureReceiptBranch<TResult>,
): CaptureReceiptBranch<TResult> {
  if (current.stage === "absent" || next.stage === "absent") {
    if (current.stage !== next.stage) {
      throw new Error("CAPTURE_RECEIPT_BRANCH_MISMATCH");
    }
    return current;
  }
  if (current.downstreamKey !== next.downstreamKey) {
    throw new Error("CAPTURE_RECEIPT_BRANCH_MISMATCH");
  }
  // A terminal result is immutable, including when another execution also finished.
  if (current.stage === "terminal") return current;
  return branchRank(next) >= branchRank(current) ? next : current;
}

function mergedState(
  current: CaptureSubmissionReceipt,
  next: CaptureSubmissionReceipt,
  transaction: CaptureSubmissionReceipt["transaction"],
): CaptureSubmissionReceipt["state"] {
  if (transaction.stage === "absent" || transaction.stage === "terminal") {
    return "completed";
  }
  if (transaction.stage === "retryable"
    || current.state === "partial-retryable" || next.state === "partial-retryable") {
    return "partial-retryable";
  }
  return current.state === "processing" || next.state === "processing"
    ? "processing" : "claimed";
}

export class FirebaseCaptureSubmissionReceiptStore
  implements CaptureSubmissionReceiptPort
{
  constructor(
    private readonly database: firestore.Firestore,
    private readonly now: () => string = () => new Date().toISOString(),
    private readonly access?: FirebaseCaptureWriteAccess,
  ) {}

  private async claimOrLoad(reference: firestore.DocumentReference, receipt: CaptureSubmissionReceipt) {
    const data = {
      ...receipt,
      schemaVersion: 1,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    };
    const access = this.access;
    if (access) {
      return this.database.runTransaction(async transaction => {
        const [snapshot] = await access.read(transaction, reference);
        if (snapshot.exists) return snapshot;
        transaction.create(reference, { ...data, membershipGeneration: access.membershipGeneration });
        return undefined;
      });
    }
    try {
      await reference.create(data);
      return undefined;
    } catch (error) {
      if (!alreadyExists(error)) throw error;
      return reference.get();
    }
  }

  async claim(input: {
    readonly envelope: CaptureBranchEnvelope;
    readonly payloadFingerprint: string;
  }): Promise<CaptureReceiptClaimResult> {
    const reference = this.database
      .collection("households")
      .doc(input.envelope.householdId)
      .collection("captureSubmissionReceipts")
      .doc(
        receiptId(
          input.envelope.householdId,
          input.envelope.rootIdempotencyKey,
        ),
      );
    const receipt: CaptureSubmissionReceipt = {
      householdId: input.envelope.householdId,
      rootIdempotencyKey: input.envelope.rootIdempotencyKey,
      payloadFingerprint: input.payloadFingerprint,
      state: "claimed",
      transaction:
        input.envelope.transactionBranch === undefined
          ? { stage: "absent" }
          : {
              stage: "pending",
              downstreamKey: input.envelope.transactionBranch.branchKey,
            },
    };
    const snapshot = await this.claimOrLoad(reference, receipt);
    if (snapshot === undefined) return { kind: "claimed", receipt };
    if (!snapshot.exists) throw new Error("CAPTURE_RECEIPT_CONCURRENTLY_REMOVED");
    const existing = fromData(snapshot.data() ?? {});
    const matches = existing.payloadFingerprint === input.payloadFingerprint ||
      (input.envelope.verifiedRawInput !== undefined &&
        existing.payloadFingerprint === `sha256:${hash(JSON.stringify(canonicalEnvelope(input.envelope)))}`);
    return matches
      ? ({ kind: "existing", receipt: existing } as const)
      : ({
          kind: "conflict",
          code: "IDEMPOTENCY_PAYLOAD_MISMATCH",
        } as const);
  }

  async save(receipt: CaptureSubmissionReceipt): Promise<CaptureSubmissionReceipt> {
    const reference = this.database
      .collection("households")
      .doc(receipt.householdId)
      .collection("captureSubmissionReceipts")
      .doc(receiptId(receipt.householdId, receipt.rootIdempotencyKey));
    return this.database.runTransaction(async (transaction) => {
      const snapshot = this.access
        ? (await this.access.read(transaction, reference))[0]
        : await transaction.get(reference);
      if (!snapshot.exists) throw new Error("CAPTURE_RECEIPT_NOT_CLAIMED");
      const current = fromData(snapshot.data() ?? {});
      if (current.payloadFingerprint !== receipt.payloadFingerprint) {
        throw new Error("IDEMPOTENCY_PAYLOAD_MISMATCH");
      }
      if (current.householdId !== receipt.householdId
        || current.rootIdempotencyKey !== receipt.rootIdempotencyKey) {
        throw new Error("CAPTURE_RECEIPT_IDENTITY_MISMATCH");
      }
      const nextTransaction = advancedBranch(current.transaction, receipt.transaction);
      // Replay must preserve the first terminal results and their original TTL.
      if (current.state === "completed") return current;
      const state = mergedState(current, receipt, nextTransaction);
      if (state === current.state && nextTransaction === current.transaction) {
        return current;
      }
      const saved: CaptureSubmissionReceipt = {
        ...current,
        state,
        transaction: nextTransaction,
      };
      const now = this.now();
      transaction.update(
        reference,
        {
          state,
          transaction: saved.transaction,
          updatedAt: FieldValue.serverTimestamp(),
          ...(state === "completed"
            ? { terminalAt: now, expiresAt: terminalExpiry(now) }
            : {}),
        },
      );
      return saved;
    });
  }
}
