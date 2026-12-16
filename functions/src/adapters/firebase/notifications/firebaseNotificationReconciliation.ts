import { createHash } from "node:crypto";
import type * as firestore from "firebase-admin/firestore";
import type { DeliveryReconciliationStore, DeliveryReconciliationTransaction, ReconciliableDeliveryRecord } from "../../../contexts/notifications/application/ports/outbound/deliveryReconciliationPorts";
import { createDeliveryReconciliationApplication } from "../../../contexts/notifications/application/deliveryReconciliationApplication";
import { FirebaseDeliveryAssuranceStore } from "./firebaseNotificationDeliveryAdapters";
import { firestoreInstantAsIso, firestoreTtlAfter, firestoreTtlTimestamp } from "../shared/firestoreTtl";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const STUCK_AFTER_MS = 3 * 60_000;

export class FirebaseDeliveryReconciliationStore implements DeliveryReconciliationStore {
  constructor(private readonly database: firestore.Firestore) {}
  runForDelivery<T>(deliveryId: string, operation: (transaction: DeliveryReconciliationTransaction) => Promise<T>): Promise<T> {
    const reference = this.database.collection("notificationDeliveries").doc(hash(deliveryId));
    const outbox = this.database.collection("outboxEvents").doc(hash(`notification-delivery-terminal:${deliveryId}`));
    return this.database.runTransaction(async (transaction) => {
      const [current, priorEvent] = await transaction.getAll(reference, outbox);
      return operation({
        readDelivery: async () => current.exists ? current.data() as ReconciliableDeliveryRecord : null,
        saveDelivery: async (record) => {
          transaction.set(reference, { ...record, expiresAt: firestoreTtlTimestamp(record.expiresAt!) }, { merge: true });
        },
        appendTerminalEventOnce: async (event) => {
          if (!priorEvent.exists) transaction.create(outbox, {
            eventId: event.eventId, eventType: "NotificationDeliveryTerminated", eventVersion: 1,
            householdId: event.householdId, aggregateId: event.deliveryId, occurredAt: event.occurredAt,
            payload: { deliveryId: event.deliveryId, status: event.status }, status: "completed", terminalAt: event.occurredAt,
            expiresAt: firestoreTtlAfter(event.occurredAt), schemaVersion: 1,
          });
        },
      });
    });
  }
}

/** 이전 Shortcut Inbox를 공통 delivery로 옮길 때 이미 시작한 provider 시도를 재전송하지 않습니다. */
export class FirebaseLegacyShortcutNotificationGuard {
  constructor(private readonly database: firestore.Firestore) {}
  async completion(eventId: string, householdId: string, now: string): Promise<"delivered" | "failed" | undefined> {
    const reference = this.database.collection("shortcutNotificationInboxes").doc(hash(eventId));
    return this.database.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(reference);
      if (!snapshot.exists) return undefined;
      const data = snapshot.data()!;
      if (data.status === "completed") {
        if (data.householdId === undefined) transaction.set(reference, { householdId }, { merge: true });
        return data.outcome === "delivered" ? "delivered" : "failed";
      }
      const started = firestoreInstantAsIso(data.createdAt);
      if (started !== undefined && Date.parse(now) - Date.parse(started) < STUCK_AFTER_MS) throw new Error("SHORTCUT_NOTIFICATION_IN_PROGRESS");
      transaction.set(reference, {
        householdId, status: "completed", outcome: "unknown-provider-outcome", terminalAt: now, expiresAt: firestoreTtlAfter(now),
        deliveries: Array.isArray(data.deliveries) ? data.deliveries.map((delivery: Record<string, unknown>) => ({ ...delivery, status: "unknown-provider-outcome" })) : [],
      }, { merge: true });
      return "failed";
    });
  }
}

export async function reconcileInterruptedNotificationDeliveries(database: firestore.Firestore, now: string, limit = 100): Promise<number> {
  const cutoff = new Date(Date.parse(now) - STUCK_AFTER_MS);
  const [deliveries, legacy] = await Promise.all([
    database.collection("notificationDeliveries").where("status", "==", "sending")
      .where("createdAt", "<=", cutoff).limit(limit)
      .select("deliveryId", "intentId", "eventId", "providerAttemptStartedAt", "createdAt").get(),
    database.collection("shortcutNotificationInboxes").where("status", "==", "in-progress")
      .where("createdAt", "<=", cutoff).limit(limit).select("eventId", "householdId").get(),
  ]);
  const application = createDeliveryReconciliationApplication(new FirebaseDeliveryReconciliationStore(database));
  const store = new FirebaseDeliveryAssuranceStore(database);
  // 같은 알림은 이 페이지에서 복구할 마지막 기기 직후에 전체 기기의 최신 상태를 확인합니다.
  const lastDelivery = new Map<string, string>();
  const interrupted = deliveries.docs.flatMap((document) => {
    const data = document.data();
    if (typeof data.deliveryId !== "string") return [];
    const started = firestoreInstantAsIso(data.providerAttemptStartedAt ?? data.createdAt);
    if (started !== undefined && Date.parse(started) > cutoff.getTime()) return [];
    const key = typeof data.intentId === "string" && typeof data.eventId === "string"
      ? JSON.stringify([data.intentId, data.eventId]) : undefined;
    if (key !== undefined) lastDelivery.set(key, document.id);
    return [{ data, key, id: document.id }];
  });
  let completed = 0;
  for (const { data, key, id } of interrupted) {
    await application.reconcileStuckDelivery(data.deliveryId, now);
    if (key !== undefined && lastDelivery.get(key) === id) {
      const siblings = await store.listIntentDeliveries(data.intentId);
      if (siblings.every((delivery) => delivery.status !== "queued" && delivery.status !== "sending")) {
        await store.completeIntent({ intentId: data.intentId, eventId: data.eventId, terminalAt: now, expiresAt: new Date(Date.parse(now) + 30 * 86400000).toISOString() });
      }
    }
    completed += 1;
  }
  const guard = new FirebaseLegacyShortcutNotificationGuard(database);
  const inboxes = legacy.docs.map(document => document.data());
  const missing = new Set(inboxes.flatMap(data =>
    data.householdId == null && typeof data.eventId === "string" ? [data.eventId] : [],
  ));
  const events = missing.size === 0 ? [] : await database.getAll(
    ...Array.from(missing, id => database.collection("outboxEvents").doc(id)),
    { fieldMask: ["householdId"] },
  );
  const owners = new Map(events.map(event => [event.id, event.data()?.householdId]));
  for (const data of inboxes) {
    if (typeof data.eventId !== "string") continue;
    const householdId = data.householdId ?? owners.get(data.eventId);
    if (typeof householdId === "string") { await guard.completion(data.eventId, householdId, now); completed += 1; }
  }
  return completed;
}
