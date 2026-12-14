import type * as firestore from "firebase-admin/firestore";
import { FieldValue } from "firebase-admin/firestore";

import type {
  CaptureCancellationPersistenceCommand,
} from "../../../contexts/payment-capture/android-payment-ingestion/application/ports/out/captureLedgerPersistencePort";
import type { CaptureTransactionBranchResult } from "../../../contexts/payment-capture/android-payment-ingestion/application/ports/in/captureBranchSubmissionInputPort";
import { captureCancellationSearchWindow, matchesCapturedApprovalCancellation } from "../../../contexts/payment-capture/android-payment-ingestion/domain/policies/capturedApprovalCancellation";
import { planCaptureLineageCancellation } from "../../../contexts/household-finance/ledger/domain/policies/captureLineageCancellationGraph";
import { FirebaseTransactionalOutbox } from "../outbox/firebaseTransactionalOutbox";
import { readForeignPayment, type ForeignPayment } from "../../../contexts/household-finance/ledger/public";
import { FINGERPRINT_VERSION, hash } from "./captureLedgerIdentity";

function lineageIds(data: FirebaseFirestore.DocumentData): readonly string[] {
  const provenance =
    typeof data.provenance === "object" && data.provenance !== null
      ? (data.provenance as FirebaseFirestore.DocumentData)
      : undefined;
  const values = [
    data.captureLineageId,
    data.sourceFingerprint,
    provenance?.captureLineageId,
  ];
  if (Array.isArray(data.captureLineageIds)) values.push(...data.captureLineageIds);
  return values.filter(
    (value): value is string => typeof value === "string" && value !== "",
  );
}

function derivedParents(data: FirebaseFirestore.DocumentData): readonly string[] {
  const splitGroup =
    typeof data.splitGroup === "object" && data.splitGroup !== null
      ? (data.splitGroup as FirebaseFirestore.DocumentData)
      : undefined;
  return [
    data.derivedFromTransactionId,
    data.splitOriginalId,
    splitGroup?.originalId,
  ].filter((value): value is string => typeof value === "string" && value !== "");
}

function mergeLeafIds(data: FirebaseFirestore.DocumentData): readonly string[] {
  return Array.isArray(data.mergeLeafIds)
    ? data.mergeLeafIds.filter(
        (value): value is string => typeof value === "string" && value !== "",
      )
    : [];
}

function transactionLifecycleState(
  data: FirebaseFirestore.DocumentData,
): "active" | "superseded" | "deleted" {
  if (data.lifecycleState === "deleted" || data.deletedAt !== undefined) {
    return "deleted";
  }
  return data.lifecycleState === "superseded" ? "superseded" : "active";
}

function hasLegacyMergeSnapshot(
  data: FirebaseFirestore.DocumentData,
): boolean {
  return Array.isArray(data.mergedFrom) && data.mergedFrom.length > 0;
}

function transactionVersion(data: FirebaseFirestore.DocumentData): number {
  return typeof data.aggregateVersion === "number" &&
    Number.isSafeInteger(data.aggregateVersion) &&
    data.aggregateVersion > 0
    ? data.aggregateVersion
    : 1;
}

interface CancellationCandidate {
  readonly foreignPayment?: ForeignPayment;
  readonly documentId: string;
  readonly transactionId: string;
  readonly captureLineageId: string;
  readonly fingerprintHash: string;
  readonly approvalDate: string;
  readonly approvalAmountInWon: number;
  readonly merchant: string;
  readonly companyLabel: string;
  readonly lastFour: string;
  readonly canonicalCardId?: string;
}

function candidate(
  document: firestore.QueryDocumentSnapshot,
): CancellationCandidate | undefined {
  const data = document.data();
  const approvalAmountInWon = data.approvalAmountInWon === undefined
    ? data.amountInWon
    : data.approvalAmountInWon;
  if (
    data.observationType !== "approval" ||
    data.lifecycleState === "deleted" ||
    typeof data.transactionId !== "string" ||
    typeof data.captureLineageId !== "string" ||
    typeof data.fingerprintHash !== "string" ||
    typeof data.approvalDate !== "string" ||
    typeof data.amountInWon !== "number" ||
    !Number.isSafeInteger(approvalAmountInWon) ||
    approvalAmountInWon < data.amountInWon ||
    typeof data.merchant !== "string"
  ) {
    return undefined;
  }
  const card =
    typeof data.cardEvidence === "object" && data.cardEvidence !== null
      ? (data.cardEvidence as FirebaseFirestore.DocumentData)
      : {};
  return {
    documentId: document.id,
    transactionId: data.transactionId,
    captureLineageId: data.captureLineageId,
    fingerprintHash: data.fingerprintHash,
    approvalDate: data.approvalDate,
    approvalAmountInWon,
    foreignPayment: readForeignPayment(data.foreignPayment),
    merchant: typeof data.originalMerchant === "string" ? data.originalMerchant : data.merchant,
    companyLabel: typeof card.companyLabel === "string" ? card.companyLabel : "",
    lastFour: typeof card.lastFour === "string" ? card.lastFour : "",
    ...(typeof data.canonicalCardId === "string"
      ? { canonicalCardId: data.canonicalCardId }
      : {}),
  };
}

async function loadCancellationGraph(
  household: firestore.DocumentReference,
  transaction: firestore.Transaction,
  captureLineageId: string,
): Promise<Map<string, firestore.DocumentData>> {
  const canonical = household.collection("ledgerTransactions");
  const documents = new Map<string, firestore.DocumentData>();
  const add = (snapshots: readonly firestore.DocumentSnapshot[]) => {
    for (const document of snapshots) {
      const data = document.data();
      if (data !== undefined) documents.set(document.id, data);
    }
  };
  for (const field of ["captureLineageId", "sourceFingerprint", "provenance.captureLineageId", "captureLineageIds"]) {
    add((await transaction.get(canonical.where(field, field === "captureLineageIds" ? "array-contains" : "==", captureLineageId))).docs);
  }
  // Map 순회 중 새로 발견한 거래도 뒤이어 방문하며, 이미 읽은 ID는 한 번만 처리합니다.
  for (const [id, data] of documents) {
    // 분할/합치기 이전 버전도 부모 링크를 따라 범위를 확장합니다.
    for (const field of ["derivedFromTransactionId", "splitOriginalId", "splitGroup.originalId", "mergeLeafIds"]) {
      add((await transaction.get(canonical.where(field, field === "mergeLeafIds" ? "array-contains" : "==", id))).docs);
    }
    for (const leafId of mergeLeafIds(data)) {
      if (documents.has(leafId)) continue;
      const leaf = (await transaction.get(canonical.doc(leafId))).data();
      if (leaf?.householdId === household.id) documents.set(leafId, leaf);
    }
  }
  return documents;
}

export async function writeCaptureCancellation(
  database: firestore.Firestore,
  transaction: firestore.Transaction,
  command: CaptureCancellationPersistenceCommand,
  cancellationReceiptId: string,
): Promise<CaptureTransactionBranchResult> {
  const { householdId, branch } = command;
  const household = database.collection("households").doc(householdId);
  const window = captureCancellationSearchWindow(branch.cancellationDate);
  const captureRecords = await transaction.get(household.collection("captureRecords")
    .where("approvalDate", ">=", window.startDate)
    .where("approvalDate", "<=", window.endDate));
  const matches = captureRecords.docs
    .map(candidate)
    .filter((value): value is CancellationCandidate => value !== undefined)
    .filter((value) => matchesCapturedApprovalCancellation(branch, value));
  const distinctLineages = [
    ...new Set(matches.map((value) => value.captureLineageId)),
  ].sort((left, right) => left.localeCompare(right, "en"));
  if (distinctLineages.length === 0) return { kind: "notFound", resource: "cancellationTarget" };
  if (distinctLineages.length > 1) {
    return { kind: "needsConfirmation", captureLineageIds: distinctLineages };
  }

  const matchedCapture = matches[0];
  const { captureLineageId } = matchedCapture;
  const all = await loadCancellationGraph(household, transaction, captureLineageId);
  const original = all.get(matchedCapture.transactionId);
  if (original === undefined || !lineageIds(original).includes(captureLineageId)) {
    return { kind: "notFound", resource: "cancellationTarget" };
  }

  const { affectedTransactionIds, restorableLeafIds, invalidGraph } = planCaptureLineageCancellation({
    captureLineageId,
    transactions: [...all].map(([transactionId, data]) => ({
      transactionId,
      lifecycleState: transactionLifecycleState(data),
      captureLineageIds: lineageIds(data),
      parentTransactionIds: derivedParents(data),
      mergeLeafIds: mergeLeafIds(data),
      legacyMergeSnapshotPresent: hasLegacyMergeSnapshot(data),
    })),
  });
  if (invalidGraph || restorableLeafIds.some((transactionId) => !all.has(transactionId))) {
    return { kind: "rejected", code: "RESTORATION_SNAPSHOT_INCOMPLETE" };
  }

  const outbox = new FirebaseTransactionalOutbox(database);
  function appendEvent(
    eventType: "TransactionDeleted.v1" | "TransactionChanged.v1",
    transactionId: string,
    aggregateVersion: number,
  ) {
    outbox.append(transaction, {
      eventId: hash(`${householdId}\u0000${command.downstreamKey}\u0000${eventType}\u0000${transactionId}`),
      eventType,
      householdId,
      aggregateId: transactionId,
      aggregateVersion,
      occurredAt: branch.observedAt,
      correlationId: command.downstreamKey,
      causationId: branch.observationId,
      payload: { transactionId, captureLineageId },
    });
  }

  const ledger = household.collection("ledgerTransactions");
  for (const transactionId of affectedTransactionIds) {
    const stored = all.get(transactionId);
    if (stored === undefined) throw new Error("AFFECTED_TRANSACTION_INVARIANT_BROKEN");
    transaction.delete(ledger.doc(transactionId));
    appendEvent("TransactionDeleted.v1", transactionId, transactionVersion(stored) + 1);
  }

  for (const transactionId of restorableLeafIds) {
    const stored = all.get(transactionId);
    if (stored === undefined) throw new Error("RESTORATION_SNAPSHOT_INVARIANT_BROKEN");
    if (transactionLifecycleState(stored) === "active") continue;
    const version = transactionVersion(stored) + 1;
    transaction.set(ledger.doc(transactionId), {
      ...stored,
      householdId,
      lifecycleState: "active",
      aggregateVersion: version,
      deletedAt: FieldValue.delete(),
      deletedByMemberId: FieldValue.delete(),
      cancellationObservationId: FieldValue.delete(),
      cancellationReceiptId: FieldValue.delete(),
      updatedAt: FieldValue.serverTimestamp(),
      schemaVersion: 2,
    }, { merge: true });
    appendEvent("TransactionChanged.v1", transactionId, version);
  }

  const claim = household
    .collection("ledgerDedupKeys")
    .doc(matchedCapture.fingerprintHash);
  transaction.set(
    claim,
    {
      householdId,
      fingerprintVersion: FINGERPRINT_VERSION,
      fingerprintHash: matchedCapture.fingerprintHash,
      captureLineageId,
      state: "cancelled",
      cancelledAt: branch.observedAt,
      transactionId: FieldValue.delete(),
      claimedAt: FieldValue.delete(),
      createdAt: FieldValue.delete(),
      cancellationReceiptId,
      schemaVersion: 1,
    },
    { merge: true },
  );
  for (const value of matches) {
    transaction.set(
      household.collection("captureRecords").doc(value.documentId),
      {
        householdId,
        captureLineageId,
        fingerprintHash: value.fingerprintHash,
        lifecycleState: "deleted",
        deletedAt: branch.observedAt,
        cancellationReceiptId,
        schemaVersion: 1,
      },
    );
  }
  const cancellationId = `cancellation-${hash(
    `${householdId}\u0000${branch.observationId}`,
  ).slice(0, 40)}`;
  transaction.create(
    household.collection("captureRecords").doc(cancellationId),
    {
      householdId,
      observationType: "cancellation",
      captureLineageId,
      fingerprintHash: matchedCapture.fingerprintHash,
      lifecycleState: "recorded",
      observedAt: branch.observedAt,
      cancellationReceiptId,
      schemaVersion: 1,
    },
  );
  return {
    kind: "cancelled",
    transactionIds: [...affectedTransactionIds].sort((left, right) => left.localeCompare(right, "en")),
  };
}
