import type * as firestore from "firebase-admin/firestore";
import { FieldValue } from "firebase-admin/firestore";

import type {
  CaptureApprovalPersistenceCommand,
} from "../../../contexts/payment-capture/android-payment-ingestion/application/ports/out/captureLedgerPersistencePort";
import type { CaptureTransactionBranchResult } from "../../../contexts/payment-capture/android-payment-ingestion/application/ports/in/captureBranchSubmissionInputPort";
import { FirebaseTransactionalOutbox } from "../outbox/firebaseTransactionalOutbox";
import { ledgerAmountAndScheduleFields } from "../ledger/ledgerDocumentMapping";
import { isDeviceOnlyHousehold } from "../privacy/deviceOnly";
import { approvalFingerprint, deterministicIds, FINGERPRINT_VERSION, hash } from "./captureLedgerIdentity";

function digits(value: string | undefined): string {
  return (value ?? "").replace(/\D/gu, "").slice(-4);
}

function displayToken(value: string | undefined): string {
  const token = (value ?? "")
    .replace(/[xX＊]/gu, "*")
    .replace(/[^0-9*]/gu, "")
    .slice(-4);
  return token.length === 4 ? token : digits(value);
}

function cardDisplay(
  card: CaptureApprovalPersistenceCommand["branch"]["cardEvidence"],
  resolved:
    CaptureApprovalPersistenceCommand["branch"]["resolvedCardEvidence"],
): string {
  if (resolved !== undefined) {
    return `${resolved.companyLabel}(${resolved.lastFour})`;
  }
  if (card === undefined) return "자동 수집";
  const token = displayToken(card.maskedToken);
  return token === ""
    ? card.companyLabel
    : `${card.companyLabel}(${token})`;
}

function appendDuplicateEvent(
  database: firestore.Firestore,
  transaction: firestore.Transaction,
  command: CaptureApprovalPersistenceCommand,
  existingTransactionId: string,
): string {
  const eventId = hash(
    `${command.householdId}\u0000${command.downstreamKey}\u0000CaptureDuplicateObserved.v1`,
  );
  transaction.create(database.collection("outboxEvents").doc(eventId), {
    eventId,
    eventType: "CaptureDuplicateObserved",
    eventVersion: 1,
    producerContext: "payment-capture.intake",
    householdId: command.householdId,
    aggregateId: existingTransactionId,
    aggregateVersion: 1,
    occurredAt: command.branch.occurredAt,
    correlationId: command.downstreamKey,
    causationId: command.branch.observationId,
    payload: {
      transactionId: existingTransactionId,
      creatorMemberId: command.branch.creatorMemberId,
      originChannel: command.branch.originChannel,
      ...(isDeviceOnlyHousehold(command.householdId) ? { deviceDelivery: true } : {}),
    },
    status: "pending",
    schemaVersion: 1,
    createdAt: FieldValue.serverTimestamp(),
  });
  return eventId;
}

export function prepareCaptureApproval(
  database: firestore.Firestore,
  command: CaptureApprovalPersistenceCommand,
) {
  const household = database.collection("households").doc(command.householdId);
  const fingerprintHash = approvalFingerprint(command);
  const dedup = household.collection("ledgerDedupKeys").doc(fingerprintHash);
  const ids = deterministicIds(command.householdId, fingerprintHash);
  const card = command.branch.cardEvidence;
  const forwardKey = command.branch.originChannel === "android-notification" &&
    card?.maskedToken !== undefined && /^\d{4}$/u.test(card.maskedToken)
    ? `${card.companyLabel}:${card.maskedToken}` : undefined;
  const preferenceRefs = forwardKey === undefined ? [] :
    [household.collection("notificationRecipientPreferences").doc(command.branch.creatorMemberId)];
  return { kind: "approval" as const, database, household, command, fingerprintHash, dedup, ids, forwardKey, preferenceRefs };
}

export function captureCardRecipient(
  { forwardKey, command }: ReturnType<typeof prepareCaptureApproval>, preferences?: firestore.DocumentSnapshot,
) {
  const recipient: unknown = forwardKey === undefined ? undefined : preferences?.get("androidCardRecipients")?.[forwardKey];
  return typeof recipient === "string" && recipient.length > 0 && recipient !== command.branch.creatorMemberId
    ? recipient : undefined;
}

export function writeCaptureApproval(
  transaction: firestore.Transaction,
  approval: ReturnType<typeof prepareCaptureApproval>,
  claimSnapshot: firestore.DocumentSnapshot,
  preferences?: firestore.DocumentSnapshot,
  retryOnDeviceVisit = false,
): CaptureTransactionBranchResult {
  const { database, household, command, fingerprintHash, dedup, ids } = approval;
  const { branch, householdId } = command;
  if (claimSnapshot.exists) {
    const claim = claimSnapshot.data() ?? {};
    const existingTransactionId =
      typeof claim.transactionId === "string"
        ? claim.transactionId
        : ids.transactionId;
    const editable = claim.state !== "cancelled";
    const followUp =
      branch.originChannel === "ios-shortcut" && claim.cardRecipientMemberId !== branch.creatorMemberId
        ? {
            kind: "outboxQueued" as const,
            eventType: "CaptureDuplicateObserved.v1" as const,
            eventId: appendDuplicateEvent(
              database,
              transaction,
              command,
              existingTransactionId,
            ),
          }
        : ({ kind: "notRequested" } as const);
    return {
      kind: "duplicate",
      existingTransactionId,
      editable,
      followUp,
    };
  }

  const canonical = household
    .collection("ledgerTransactions")
    .doc(ids.transactionId);
  const captureRecord = household
    .collection("captureRecords")
    .doc(ids.captureId);
  const localTime = branch.occurredAt.slice(11, 16);
  const display = cardDisplay(
    branch.cardEvidence,
    branch.resolvedCardEvidence,
  );
  const cardRecipientMemberId = captureCardRecipient(approval, preferences);
  const normalPolicy = branch.originChannel === "android-notification" ? "android-quick-edit-only" : "creator-notification";
  const notificationPolicy = cardRecipientMemberId === undefined ? normalPolicy : "android-quick-edit-and-ios-card-recipient";
  const ledgerDocument = {
    ...(branch.foreignPayment === undefined ? {} : { foreignPayment: branch.foreignPayment }),
    householdId,
    transactionType: "expense",
    lifecycleState: "active",
    merchant: branch.merchant,
    originalMerchant: branch.originalMerchant,
    ...ledgerAmountAndScheduleFields({
      amountInWon: branch.amountInWon,
      categoryId: branch.categoryId,
      accountingDate: branch.accountingDate,
      localTime,
    }),
    memo: branch.memo,
    cardType: "captured",
    cardDisplay: display,
    cardName: display,
    creatorMemberId: branch.creatorMemberId,
    createdBy: branch.creatorMemberId,
    source: branch.sourceType,
    originChannel: branch.originChannel,
    captureId: ids.captureId,
    captureLineageId: ids.captureLineageId,
    aggregateVersion: 1,
    suppressAutomaticNotification: notificationPolicy === "android-quick-edit-only",
    notificationPolicy,
    ...(branch.canonicalCardId === undefined
      ? {}
      : { canonicalCardId: branch.canonicalCardId }),
    ...(branch.localCurrencyType === undefined
      ? {}
      : { localCurrencyType: branch.localCurrencyType }),
    schemaVersion: 2,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  };
  transaction.create(canonical, ledgerDocument);
  transaction.create(captureRecord, {
    ...(branch.foreignPayment === undefined ? {} : { foreignPayment: branch.foreignPayment }),
    householdId,
    captureId: ids.captureId,
    captureLineageId: ids.captureLineageId,
    transactionId: ids.transactionId,
    observationId: branch.observationId,
    observationType: "approval",
    lifecycleState: "active",
    approvalDate: branch.accountingDate,
    occurredAt: branch.occurredAt,
    amountInWon: branch.amountInWon,
    ...(branch.approvalAmountInWon === undefined
      ? {}
      : { approvalAmountInWon: branch.approvalAmountInWon }),
    merchant: branch.merchant,
    originalMerchant: branch.originalMerchant,
    cardEvidence: {
      companyLabel: branch.cardEvidence?.companyLabel ?? "",
      lastFour: digits(branch.cardEvidence?.maskedToken),
      maskedToken: displayToken(branch.cardEvidence?.maskedToken),
    },
    ...(branch.canonicalCardId === undefined
      ? {}
      : { canonicalCardId: branch.canonicalCardId }),
    creatorMemberId: branch.creatorMemberId,
    originChannel: branch.originChannel,
    sourceType: branch.sourceType,
    parser: branch.parser,
    rawPayloadHash: branch.rawPayloadHash,
    fingerprintVersion: FINGERPRINT_VERSION,
    fingerprintHash,
    schemaVersion: 1,
    createdAt: FieldValue.serverTimestamp(),
  });
  transaction.create(dedup, {
    householdId,
    fingerprintVersion: FINGERPRINT_VERSION,
    fingerprintHash,
    transactionId: ids.transactionId,
    captureLineageId: ids.captureLineageId,
    state: "active",
    ...(cardRecipientMemberId === undefined ? {} : { cardRecipientMemberId }),
    claimedAt: branch.occurredAt,
    schemaVersion: 1,
    createdAt: FieldValue.serverTimestamp(),
  });
  new FirebaseTransactionalOutbox(database).append(transaction, {
    eventId: recordedEventId(householdId, command.downstreamKey),
    retryOnDeviceVisit,
    eventType: "TransactionRecorded.v1",
    householdId,
    aggregateId: ids.transactionId,
    aggregateVersion: 1,
    occurredAt: branch.occurredAt,
    correlationId: command.downstreamKey,
    causationId: branch.observationId,
    payload: {
      transactionId: ids.transactionId,
      creatorMemberId: branch.creatorMemberId,
      originChannel: branch.originChannel,
      ...(isDeviceOnlyHousehold(householdId) && (branch.originChannel === "ios-shortcut" || cardRecipientMemberId)
        ? { deviceDelivery: true } : {}),
      ...(cardRecipientMemberId === undefined ? {} : { cardRecipientMemberId }),
      creatorDelivery:
        branch.originChannel === "android-notification"
          ? "none"
          : "self",
      clientFollowUp:
        branch.originChannel === "android-notification"
          ? "android-quick-edit"
          : "notification",
    },
  });
  return {
    kind: "recorded",
    transactionId: ids.transactionId,
    editable: true,
    captureLineageId: ids.captureLineageId,
    aggregateVersion: 1,
    quickEditSnapshot: {
      transactionId: ids.transactionId,
      merchant: ledgerDocument.merchant,
      amountInWon: ledgerDocument.amountInWon,
      accountingDate: ledgerDocument.accountingDate,
      localTime,
      categoryId: ledgerDocument.categoryId,
      memo: ledgerDocument.memo,
      aggregateVersion: 1,
    },
  };
}

export function recordedEventId(householdId: string, downstreamKey: string) {
  return hash(`${householdId}\u0000${downstreamKey}\u0000TransactionRecorded.v1`);
}
