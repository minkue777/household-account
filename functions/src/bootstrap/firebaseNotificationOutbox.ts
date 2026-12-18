import { onDocumentCreated } from "firebase-functions/v2/firestore";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { db, messaging, REGION } from "../config";
import { deviceWorkFor } from "../adapters/firebase/privacy/deviceWork";
import { isKmsAccountRequest, usesDeviceKey } from "../adapters/firebase/privacy/deviceOnly";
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

async function dispatch(snapshot: FirebaseFirestore.DocumentSnapshot, event: NotificationEnvelope, consumer = dispatcher) {
  const result = await consumer.consume(event);
  if (result.kind === "Ignored") return;
  const terminalAt = new Date().toISOString();
  await snapshot.ref.update({
    notificationConsumerStatus: result.kind,
    ...("code" in result ? { notificationConsumerCode: result.code } : {}),
    notificationConsumerProcessedAt: terminalAt, terminalAt, expiresAt: firestoreTtlAfter(terminalAt),
  }, { lastUpdateTime: snapshot.updateTime! });
  return result.status;
}

/** 기기 또는 지정 계정이 원장을 열 수 있는 요청 안에서만 미리보기를 발송한다. */
export async function dispatchDeviceNotification(householdId: string, eventId: string, expenseId: string) {
  if (!isKmsAccountRequest(householdId) && !deviceWorkFor(householdId)) throw new Error("DEVICE_WORK_UNAVAILABLE");
  return dispatchExpense(householdId, eventId, expenseId);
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
  // 'sending' 선점 전에 기기 응답을 확인한다. 끊기면 원장 영수증부터 다시 시도한다.
  const store = new FirebaseDeliveryAssuranceStore(db, preview && { ...preview, householdId, expenseId });
  await store.readExpensePreview(householdId, expenseId, true);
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
