import type * as firestore from "firebase-admin/firestore";
import { matchesDevicePilot } from "../privacy/devicePilot";
import { isProtectedHousehold } from "../privacy/householdPrivacy";
import { FieldValue } from "firebase-admin/firestore";

import type {
  CaptureCancellationPersistenceCommand,
} from "../../../contexts/payment-capture/android-payment-ingestion/application/ports/out/captureLedgerPersistencePort";
import type { CaptureTransactionBranchResult } from "../../../contexts/payment-capture/android-payment-ingestion/application/ports/in/captureBranchSubmissionInputPort";
import { captureCancellationSearchWindow, matchesCapturedApprovalCancellation } from "../../../contexts/payment-capture/android-payment-ingestion/domain/policies/capturedApprovalCancellation";
import { planCaptureLineageCancellation } from "../../../contexts/household-finance/ledger/domain/policies/captureLineageCancellationGraph";
import { FirebaseTransactionalOutbox } from "../outbox/firebaseTransactionalOutbox";
import { readForeignPayment, type ForeignPayment } from "../../../contexts/household-finance/ledger/public";
import { lineageQueries } from "../ledger/lineageQueries";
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
  readonly maskedToken?: string;
  readonly canonicalCardId?: string;
}

function candidate(
  document: firestore.DocumentSnapshot,
): CancellationCandidate | undefined {
  const data = document.data();
  if (!data) return undefined;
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
    maskedToken: typeof card.maskedToken === "string" ? card.maskedToken : undefined,
    ...(typeof data.canonicalCardId === "string"
      ? { canonicalCardId: data.canonicalCardId }
      : {}),
  };
}

const approvalEvidence = [
  "householdId", "observationType", "lifecycleState", "transactionId", "captureLineageId",
  "fingerprintHash", "approvalDate", "amountInWon", "approvalAmountInWon", "foreignPayment",
  "merchant", "originalMerchant", "cardEvidence", "canonicalCardId",
];

async function readApprovals(
  database: firestore.Firestore,
  transaction: firestore.Transaction,
  { householdId, branch }: CaptureCancellationPersistenceCommand,
): Promise<readonly firestore.DocumentSnapshot[]> {
  const window = captureCancellationSearchWindow(branch.cancellationDate);
  const period = database.collection("households").doc(householdId).collection("captureRecords")
    .where("approvalDate", ">=", window.startDate)
    .where("approvalDate", "<=", window.endDate);
  if (await isProtectedHousehold(database, householdId)) {
    // 암호화된 금액은 DB에서 비교할 수 없으므로 같은 트랜잭션에서 금액 후보의 증빙만 추가로 엽니다.
    const foreign = branch.foreignPayment;
    const amounts = await transaction.get(foreign
      ? period.select("householdId", "foreignPayment")
      : period.select("householdId", "approvalAmountInWon", "amountInWon"));
    const matches = amounts.docs.filter(doc => foreign
      ? doc.get("foreignPayment")?.amount === foreign.amount
      : (doc.get("approvalAmountInWon") ?? doc.get("amountInWon")) === branch.amountInWon);
    if (!matches.length) return [];
    return transaction.getAll(...matches.map(doc => doc.ref), { fieldMask: approvalEvidence });
  }
  // 과거 원화 승인은 총액 필드가 없고, 외화 승인과 취소의 환율은 다를 수 있습니다.
  const queries = branch.foreignPayment
    ? [period.where("foreignPayment.amount", "==", branch.foreignPayment.amount)]
    : [period.where("amountInWon", "==", branch.amountInWon), period.where("approvalAmountInWon", "==", branch.amountInWon)];
  const rows = await Promise.all(queries.map(query => transaction.get(query.select(...approvalEvidence))));
  return rows.flatMap(snapshot => snapshot.docs);
}

async function loadCancellationGraph(
  household: firestore.DocumentReference,
  transaction: firestore.Transaction,
  captureLineageId: string,
): Promise<Map<string, firestore.DocumentData>> {
  const canonical = household.collection("ledgerTransactions");
  const documents = new Map<string, firestore.DocumentData>();
  const pending: string[] = [];
  function add(id: string, data: firestore.DocumentData) {
    if (documents.has(id)) return;
    documents.set(id, data);
    pending.push(id);
  }
  async function addLinks(ids: readonly string[], fields: string[]) {
    const queries = fields.flatMap(field => lineageQueries(canonical, field, ids));
    const snapshots = await Promise.all(queries.map(query => transaction.get(query)));
    for (const snapshot of snapshots) {
      for (const doc of snapshot.docs) add(doc.id, doc.data());
    }
  }
  await addLinks([captureLineageId], [
    "captureLineageId", "sourceFingerprint", "provenance.captureLineageId", "captureLineageIds",
  ]);
  const checkedLeaves = new Set<string>();
  // 같은 단계의 분할·병합 원본을 함께 읽고, 새로 발견한 거래만 한 번씩 확장합니다.
  while (pending.length) {
    const ids = pending.splice(0);
    await addLinks(ids, ["derivedFromTransactionId", "splitOriginalId", "splitGroup.originalId", "mergeLeafIds"]);
    const missing = ids.flatMap(id => mergeLeafIds(documents.get(id)!)).filter(leafId => {
      if (documents.has(leafId) || checkedLeaves.has(leafId)) return false;
      checkedLeaves.add(leafId);
      return true;
    });
    if (missing.length) {
      const leaves = await transaction.getAll(...missing.map(id => canonical.doc(id)));
      for (const doc of leaves) {
        const data = doc.data();
        if (data?.householdId === household.id) add(doc.id, data);
      }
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
  const byId = new Map<string, CancellationCandidate>();
  for (const doc of await readApprovals(database, transaction, command)) {
    const value = candidate(doc);
    if (value && matchesCapturedApprovalCancellation(branch, value)) byId.set(doc.id, value);
  }
  // 두 금액 조건을 합친 뒤에도 기존 날짜·문서 순서로 대표 승인을 선택합니다.
  const matches = [...byId.values()].sort((a, b) =>
    a.approvalDate.localeCompare(b.approvalDate) || Buffer.compare(Buffer.from(a.documentId), Buffer.from(b.documentId)));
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

  const transactions = [...all].map(([transactionId, data]) => ({
    transactionId,
    lifecycleState: transactionLifecycleState(data),
    captureLineageIds: lineageIds(data),
    parentTransactionIds: derivedParents(data),
    mergeLeafIds: mergeLeafIds(data),
    legacyMergeSnapshotPresent: hasLegacyMergeSnapshot(data),
  }));
  const splitParents = new Set(transactions.flatMap(node =>
    node.lifecycleState === "deleted" ? [] : node.parentTransactionIds,
  ));
  let restoreSplitMergeLeaves = false;
  if (transactions.some(node => node.lifecycleState === "superseded" && splitParents.has(node.transactionId) &&
      (node.mergeLeafIds.length > 0 || node.legacyMergeSnapshotPresent))) {
    const [configuration, house] = await transaction.getAll(database.doc("operations/devicePrivacyPilot"), household);
    restoreSplitMergeLeaves = matchesDevicePilot(householdId, configuration.data(), house.data());
  }
  const { affectedTransactionIds, restorableLeafIds, invalidGraph } = planCaptureLineageCancellation({
    captureLineageId,
    transactions,
    restoreSplitMergeLeaves,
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
