import { createHash } from "node:crypto";
import type * as firestore from "firebase-admin/firestore";
import type { NotificationHouseholdPurgeStore, NotificationOwnedRecord, NotificationPurgePageReceipt, NotificationPurgePageTransaction } from "../../../contexts/notifications/application/ports/outbound/notificationHouseholdPurgeStore";
import { notificationPurgeCheckpointKey } from "../../../contexts/notifications/domain/policies/notificationPurgePolicy";
import { createNotificationHouseholdPurgeApplication } from "../../../contexts/notifications/public";
import type { NotificationHouseholdPurgeInputPort, NotificationPurgePageResult } from "../../../contexts/notifications/application/ports/in/notificationHouseholdPurgePort";

export class FirebaseNotificationHouseholdPurgeStore implements NotificationHouseholdPurgeStore {
  constructor(private readonly database: firestore.Firestore, private readonly limit = 100) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error("INVALID_NOTIFICATION_PURGE_PAGE_SIZE");
  }
  pageSize() { return this.limit; }
  runPage<T>(input: { householdId: string; processId: string; checkpoint: string }, operation: (transaction: NotificationPurgePageTransaction) => Promise<T>): Promise<T> {
    const receipt = this.database.collection("households").doc(input.householdId).collection("notificationPurgeReceipts")
      .doc(createHash("sha256").update(JSON.stringify([input.processId, input.checkpoint])).digest("hex"));
    // notificationPurgeRecordKey의 접두사 순서입니다. 같은 kind에서도 경로가 앞선 컬렉션부터 읽습니다.
    const stores: readonly { kind: NotificationOwnedRecord["kind"]; path: string; scoped?: boolean }[] = [
      { kind: "delivery", path: "notificationDeliveries" },
      { kind: "endpoint", path: `households/${input.householdId}/notificationRecipientPreferences`, scoped: true },
      { kind: "endpoint", path: "notificationEndpoints" },
      { kind: "inbox", path: "notificationInboxes" },
      { kind: "inbox", path: "notificationMemberCleanupReceipts" },
      { kind: "inbox", path: "shortcutNotificationInboxes" },
      { kind: "intent", path: "notificationIntents" },
    ];
    return this.database.runTransaction(async (transaction) => {
      const previous = await transaction.get(receipt);
      return operation({
        readReceipt: async () => previous.exists ? previous.data() as NotificationPurgePageReceipt : null,
        listRecordsAfter: async (page) => {
          const cursor = notificationPurgeCheckpointKey(page.checkpoint);
          const records: NotificationOwnedRecord[] = [];
          for (const store of stores) {
            const prefix = `${store.kind}\u0000${store.path}/`;
            if (cursor !== null && !cursor.startsWith(prefix) && prefix < cursor) continue;
            let query: firestore.Query = this.database.collection(store.path);
            if (!store.scoped) query = query.where("householdId", "==", input.householdId);
            query = query.orderBy("__name__");
            if (cursor?.startsWith(prefix)) query = query.startAfter(cursor.slice(prefix.length));
            const snapshot = await transaction.get(query.limit(page.limit - records.length).select());
            records.push(...snapshot.docs.map((document) => ({ kind: store.kind, householdId: input.householdId, recordId: `${store.path}/${document.id}` })));
            if (records.length >= page.limit) break;
          }
          // 문서 ID는 다음 startAfter와 같은 Firestore 순서를 유지합니다.
          return records;
        },
        deleteRecords: async (records) => {
          for (const record of records) {
            const store = stores.find((candidate) => record.kind === candidate.kind && record.recordId.startsWith(`${candidate.path}/`));
            if (record.householdId !== input.householdId || store === undefined || record.recordId.slice(store.path.length + 1).includes("/")) throw new Error("NOTIFICATION_PURGE_SCOPE_MISMATCH");
            transaction.delete(this.database.collection(store.path).doc(record.recordId.slice(store.path.length + 1)));
          }
        },
        saveReceipt: async (value) => { transaction.create(receipt, { ...value, schemaVersion: 1 }); },
      });
    });
  }
}

export function createFirebaseNotificationHouseholdPurgeApplication(database: firestore.Firestore, pageSize = 100): NotificationHouseholdPurgeInputPort {
  const application = createNotificationHouseholdPurgeApplication(new FirebaseNotificationHouseholdPurgeStore(database, pageSize));
  const sources = ["notificationInboxes", "shortcutNotificationInboxes"];
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  return {
    handleHouseholdLifecycleSignal: (input) => application.handleHouseholdLifecycleSignal(input),
    async purgeHouseholdData(actor, input) {
      if (!actor.capabilities.includes("householdLifecycle:purge")) return { kind: "Forbidden", code: "PURGE_SYSTEM_CAPABILITY_REQUIRED" };
      if (input.checkpoint.startsWith("DATA:")) {
        const result = await application.purgeHouseholdData(actor, { ...input, checkpoint: input.checkpoint.slice(5) });
        return result.kind === "PageProcessed" ? { ...result, checkpoint: input.checkpoint, nextCheckpoint: `DATA:${result.nextCheckpoint}` }
          : result.kind === "PurgeCompleted" ? { ...result, checkpoint: input.checkpoint } : result;
      }
      const cursor = input.checkpoint === "START" ? [0, ""] : JSON.parse(decodeURIComponent(input.checkpoint.replace(/^OWNERSHIP:/, "")));
      const [sourceIndex, afterId] = cursor as [number, string];
      if (!Number.isInteger(sourceIndex) || sourceIndex < 0 || sourceIndex >= sources.length || typeof afterId !== "string") throw new Error("INVALID_NOTIFICATION_OWNERSHIP_CHECKPOINT");
      const receipt = database.collection("households").doc(input.householdId).collection("notificationPurgeOwnershipReceipts").doc(hash(JSON.stringify([input.processId, input.checkpoint])));
      return database.runTransaction(async (transaction) => {
        const prior = await transaction.get(receipt);
        if (prior.exists) return prior.data()!.result as NotificationPurgePageResult;
        let query: firestore.Query = database.collection(sources[sourceIndex]).orderBy("__name__");
        if (afterId !== "") query = query.startAfter(afterId);
        const page = await transaction.get(query.limit(pageSize).select("householdId", "eventId", "intentId"));
        const references = new Map<string, firestore.DocumentReference>();
        const missing = page.docs.flatMap((row) => {
          const data = row.data();
          if (typeof data.householdId === "string") return [];
          const event = typeof data.eventId === "string" ? database.collection("outboxEvents").doc(data.eventId) : undefined;
          const intent = typeof data.intentId === "string" ? database.collection("notificationIntents").doc(hash(data.intentId)) : undefined;
          if (event) references.set(event.path, event);
          if (intent) references.set(intent.path, intent);
          return [{ row, event, intent }];
        });
        const evidence = references.size ? await transaction.getAll(...references.values(), { fieldMask: ["householdId"] }) : [];
        const owners = new Map(evidence.map(document => [document.ref.path, document.data()?.householdId]));
        const updates: firestore.DocumentReference[] = [];
        for (const { row, event, intent } of missing) {
          const owner = (event && owners.get(event.path)) ?? (intent && owners.get(intent.path));
          if (typeof owner !== "string") throw new Error(`NOTIFICATION_LEGACY_OWNERSHIP_UNRESOLVED:${row.ref.path}`);
          if (owner === input.householdId) updates.push(row.ref);
        }
        const nextCheckpoint = page.size === pageSize
          ? `OWNERSHIP:${encodeURIComponent(JSON.stringify([sourceIndex, page.docs.at(-1)!.id]))}`
          : sourceIndex + 1 < sources.length ? `OWNERSHIP:${encodeURIComponent(JSON.stringify([sourceIndex + 1, ""]))}` : "DATA:START";
        const result: NotificationPurgePageResult = { kind: "PageProcessed", processId: input.processId, checkpoint: input.checkpoint, nextCheckpoint, deletedCount: 0 };
        for (const reference of updates) transaction.set(reference, { householdId: input.householdId }, { merge: true });
        transaction.create(receipt, { householdId: input.householdId, result, schemaVersion: 1 });
        return result;
      });
    },
  };
}
