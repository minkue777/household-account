import { FieldValue } from "firebase-admin/firestore";
import { onDocumentCreated } from "firebase-functions/v2/firestore";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { db, messaging, REGION } from "../config";
import { deviceWorkFor } from "../adapters/firebase/privacy/deviceWork";
import { isKmsAccountRequest, usesDeviceKey } from "../adapters/firebase/privacy/deviceOnly";
import { FirebaseCaptureMembershipResolver } from "../adapters/firebase/payment-capture/firebaseCaptureMembershipResolver";
import { CaptureMembershipLost } from "../contexts/payment-capture/android-payment-ingestion/application/ports/in/captureAuthorizationInputPort";
import { createDeliveryAssuranceApplication } from "../contexts/notifications/application/deliveryAssuranceApplication";
import { createNotificationOutboxDispatchApplication } from "../contexts/notifications/application/notificationOutboxDispatchApplication";
import { createNotificationTargetPlanner } from "../contexts/notifications/public";
import { FirebaseDeliveryAssuranceStore, FirebaseDeliveryMembershipQuery, FirebaseFidDeliveryProvider } from "../adapters/firebase/notifications/firebaseNotificationDeliveryAdapters";
import { FirebaseNotificationMemberCleanupStore } from "../adapters/firebase/notifications/firebaseNotificationMemberCleanupStore";
import { FirebaseLegacyShortcutNotificationGuard, reconcileInterruptedNotificationDeliveries } from "../adapters/firebase/notifications/firebaseNotificationReconciliation";
import { firestoreTtlAfter } from "../adapters/firebase/shared/firestoreTtl";
import { correlationIdFromOpaqueValue, setCurrentInteractiveLatencyOperation, startInteractiveLatencyInvocation } from "../observability/interactiveLatency";
import { HOUSEHOLD_NOTIFICATION_DELIVERY_OPERATION, notificationOutboxConsumerAlreadyTerminal, SHORTCUT_NOTIFICATION_DELIVERY_OPERATION } from "./notificationOutboxLatency";

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}
function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function createDispatcher(store: FirebaseDeliveryAssuranceStore) {
  return createNotificationOutboxDispatchApplication({
    delivery: createDeliveryAssuranceApplication(
      createNotificationTargetPlanner(), new FirebaseDeliveryMembershipQuery(db),
      store, new FirebaseFidDeliveryProvider(messaging), { now: () => new Date().toISOString() },
    ),
    memberRemoval: new FirebaseNotificationMemberCleanupStore(db),
    legacyShortcut: new FirebaseLegacyShortcutNotificationGuard(db),
  });
}

const dispatcher = createDispatcher(new FirebaseDeliveryAssuranceStore(db));

type NotificationEnvelope = Parameters<typeof dispatcher.consume>[0];

async function finish(snapshot: FirebaseFirestore.DocumentSnapshot, kind: string, code?: string) {
  const terminalAt = new Date().toISOString();
  await snapshot.ref.update({
    notificationConsumerStatus: kind,
    ...(code ? { notificationConsumerCode: code } : {}),
    ...(snapshot.get("deviceCaptureRetry") ? { deviceCaptureRetry: FieldValue.delete() } : {}),
    notificationConsumerProcessedAt: terminalAt, terminalAt, expiresAt: firestoreTtlAfter(terminalAt),
  }, { lastUpdateTime: snapshot.updateTime! });
}

async function dispatch(snapshot: FirebaseFirestore.DocumentSnapshot, event: NotificationEnvelope, consumer = dispatcher) {
  const result = await consumer.consume(event);
  if (result.kind === "Ignored") return;
  await finish(snapshot, result.kind, "code" in result ? result.code : undefined);
  return result.status;
}

/** 기기 또는 지정 계정이 원장을 열 수 있는 요청 안에서만 미리보기를 발송한다. */
export async function dispatchDeviceNotification(householdId: string, eventId: string, expenseId: string) {
  if (!isKmsAccountRequest(householdId) && !deviceWorkFor(householdId)) throw new Error("DEVICE_WORK_UNAVAILABLE");
  return dispatchExpense(householdId, eventId, expenseId);
}

// 접속한 기기와 원승인 발신자가 다를 수 있습니다. 발신자가 탈퇴 후 같은 계정으로
// 돌아와도 승인 영수증에 기록된 가입 세대가 달라지므로 이전 알림을 보내지 않습니다.
async function canRetryCapture(householdId: string, event: FirebaseFirestore.DocumentData) {
  const { requireCaptureMember, validCaptureId } = await import("../adapters/firebase/payment-capture/deviceCapture");
  const { recordedEventId } = await import("../adapters/firebase/payment-capture/firebaseCaptureApproval");
  const { ledgerReceiptRef } = await import("../adapters/firebase/payment-capture/firebaseCaptureLedgerPersistence");
  const { aggregateId, correlationId, payload } = event;
  const creator = payload?.creatorMemberId;
  if (!validCaptureId(creator) || !validCaptureId(aggregateId) || !text(correlationId) ||
      recordedEventId(householdId, correlationId) !== event.eventId || event.aggregateVersion !== 1) return false;
  const root = db.collection("households").doc(householdId);
  const [entry, profile, receipt] = await db.getAll(
    root.collection("ledgerTransactions").doc(aggregateId), root.collection("members").doc(creator),
    ledgerReceiptRef(db, householdId, correlationId), {
      fieldMask: ["householdId", "lifecycleState", "deletedAt", "aggregateVersion", "transactionType", "creatorMemberId",
        "status", "memberId", "linkedPrincipalUid", "removedAt", "membershipGeneration", "deviceReceipt"],
    });
  const expense = entry.data();
  const uid = profile.get("linkedPrincipalUid");
  if (!validCaptureId(uid) || expense?.householdId !== householdId || expense.creatorMemberId !== creator ||
      expense.transactionType !== "expense" || expense.lifecycleState !== "active" || expense.deletedAt != null ||
      expense.aggregateVersion !== 1 || receipt.get("householdId") !== householdId ||
      receipt.get("status") !== "completed" || !receipt.get("deviceReceipt")) return false;
  const [sender, binding] = await Promise.all([
    new FirebaseCaptureMembershipResolver(db).resolve(uid), root.collection("memberships").doc(uid).get(),
  ]);
  if (sender.kind !== "active" || sender.householdId !== householdId || sender.memberId !== creator ||
      !sender.membershipGeneration || sender.membershipGeneration !== receipt.get("membershipGeneration")) return false;
  try {
    requireCaptureMember(householdId, uid, creator, binding.data(), profile.data());
    return true;
  } catch (error) {
    if (error instanceof CaptureMembershipLost) return false;
    throw error;
  }
}

export async function retryDeviceCaptureNotifications(householdId: string): Promise<boolean> {
  if (!deviceWorkFor(householdId)) throw new Error("DEVICE_WORK_UNAVAILABLE");
  const limit = 10;
  const pending = await db.collection("outboxEvents").where("deviceCaptureRetry", "==", householdId).limit(limit).get();
  const results = await Promise.allSettled(pending.docs.map(async snapshot => {
    const event = snapshot.data();
    if (event.householdId !== householdId || event.eventId !== snapshot.id || event.eventType !== "TransactionRecorded" ||
        event.payload?.deviceDelivery !== true) throw new Error("OUTBOX_EVENT_ENVELOPE_INVALID");
    if (notificationOutboxConsumerAlreadyTerminal(event)) {
      await snapshot.ref.update({ deviceCaptureRetry: FieldValue.delete() }, { lastUpdateTime: snapshot.updateTime });
      return;
    }
    return dispatchDeviceNotification(householdId, event.eventId, event.aggregateId);
  }));
  const failed = results.find(result => result.status === "rejected");
  if (failed) throw failed.reason;
  return pending.size < limit;
}

type CapturePreview = { merchantName: string; amountInWon: number };

/** 승인 트랜잭션이 끝난 직후에만 사용합니다. 미리보기는 발송 요청의 메모리에만 둡니다. */
export function dispatchCapturePreview(householdId: string, eventId: string, expenseId: string, preview: CapturePreview) {
  if (!usesDeviceKey(householdId)) throw new Error("PRIVATE_CAPTURE_SCOPE_INVALID");
  return dispatchExpense(householdId, eventId, expenseId, preview);
}

async function dispatchExpense(householdId: string, eventId: string, expenseId: string, preview?: CapturePreview) {
  const snapshot = await db.collection("outboxEvents").doc(eventId).get();
  const data = snapshot.data();
  if (!data || notificationOutboxConsumerAlreadyTerminal(data)) return;
  const payload = record(data.payload);
  if (payload.deviceDelivery !== true) return;
  if (data.householdId !== householdId || data.eventId !== eventId || data.aggregateId !== expenseId ||
      payload.transactionId !== expenseId || data.eventVersion !== 1 || (preview && data.eventType !== "TransactionRecorded") ||
      !["TransactionRecorded", "CaptureDuplicateObserved", "HouseholdNotificationRequested"].includes(data.eventType) ||
      !Number.isFinite(Date.parse(data.occurredAt))) throw new Error("OUTBOX_EVENT_ENVELOPE_INVALID");
  // 발송 선점 전에 기기 응답을 확인합니다. 응답이 끊기면 발송 대기 표시를 유지합니다.
  if (!preview && data.deviceCaptureRetry === householdId) {
    if (!deviceWorkFor(householdId)) throw new Error("DEVICE_WORK_UNAVAILABLE");
    if (!await canRetryCapture(householdId, data)) return finish(snapshot, "NoTarget");
    const current = await new FirebaseDeliveryAssuranceStore(db).readExpensePreview(householdId, expenseId, true);
    if (!current) return finish(snapshot, "NoTarget");
    // 기기 응답을 기다리는 사이에 거래가 바뀌면 최초 승인 알림을 보내지 않습니다.
    preview = { merchantName: current.merchant, amountInWon: current.amountInWon };
  }
  const store = new FirebaseDeliveryAssuranceStore(db, preview && { ...preview, householdId, expenseId });
  const current = await store.readExpensePreview(householdId, expenseId, true);
  if (!current && data.deviceCaptureRetry === householdId) return finish(snapshot, "NoTarget");
  await dispatch(snapshot, { householdId, eventId, eventType: data.eventType + ".v1",
    occurredAt: data.occurredAt, aggregateId: expenseId, payload }, preview ? createDispatcher(store) : dispatcher);
}

export const reconcileNotificationDeliveries = onSchedule({ schedule: "every 5 minutes", region: REGION, timeoutSeconds: 120 }, async () => {
  await reconcileInterruptedNotificationDeliveries(db, new Date().toISOString());
});

export const consumeNotificationOutbox = onDocumentCreated({
  document: "outboxEvents/{eventId}", region: REGION, retry: true, timeoutSeconds: 120,
}, async (event) => {
  const snapshot = event.data;
  if (snapshot === undefined) return;
  const data = record(snapshot.data());
  const eventName = text(data.eventType);
  if (eventName === undefined || !Number.isSafeInteger(data.eventVersion)) throw new Error("OUTBOX_EVENT_TYPE_INVALID");
  const eventType = `${eventName}.v${String(data.eventVersion)}`;
  if (!["HouseholdNotificationRequested.v1", "TransactionRecorded.v1", "CaptureDuplicateObserved.v1", "HouseholdMemberRemoved.v1"].includes(eventType)) return;
  if (eventType !== "HouseholdMemberRemoved.v1" && record(data.payload).deviceDelivery === true) return;
  const latest = await snapshot.ref.get();
  if (!latest.exists || !latest.createTime?.isEqual(snapshot.createTime) ||
      notificationOutboxConsumerAlreadyTerminal(record(latest.data()))) return;
  const eventId = text(data.eventId) ?? event.params.eventId;
  const latency = startInteractiveLatencyInvocation("consumeNotificationOutbox", {
    correlationId: correlationIdFromOpaqueValue(eventId),
    elapsedBeforeInvocationMs: Math.max(0, Date.now() - snapshot.createTime.toMillis()),
  });
  return latency.run(async () => {
    setCurrentInteractiveLatencyOperation(eventType === "HouseholdNotificationRequested.v1"
      ? HOUSEHOLD_NOTIFICATION_DELIVERY_OPERATION : SHORTCUT_NOTIFICATION_DELIVERY_OPERATION);
    try {
      const householdId = text(data.householdId);
      const occurredAt = text(data.occurredAt);
      if (householdId === undefined || occurredAt === undefined || !Number.isFinite(Date.parse(occurredAt))) throw new Error("OUTBOX_EVENT_ENVELOPE_INVALID");
      const status = await dispatch(latest, { eventId, eventType, householdId, occurredAt, aggregateId: text(data.aggregateId), payload: record(data.payload) });
      if (status) latency.complete(status);
    } catch (error) {
      latency.complete("failed");
      throw error;
    }
  });
});
