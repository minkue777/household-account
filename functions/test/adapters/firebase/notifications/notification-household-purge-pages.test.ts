import type { Firestore } from "firebase-admin/firestore";
import { describe, expect, it } from "vitest";
import { createFirebaseNotificationHouseholdPurgeApplication } from "../../../../src/adapters/firebase/notifications/firebaseNotificationHouseholdPurgeStore";
import { InMemoryFirestore } from "../../../support/in-memory-firestore";

const actor = { systemRef: "purge", capabilities: ["householdLifecycle:purge" as const] };
const scope = { householdId: "한글%:🏠", processId: "purge" };
const preferences = `households/${scope.householdId}/notificationRecipientPreferences`;
const paths = [
  ["delivery", "notificationDeliveries"],
  ["endpoint", preferences],
  ["endpoint", "notificationEndpoints"],
  ["inbox", "notificationInboxes"],
  ["inbox", "notificationMemberCleanupReceipts"],
  ["inbox", "shortcutNotificationInboxes"],
  ["intent", "notificationIntents"],
];

describe("[PUSH-013] 가구 알림 데이터 삭제 페이지", () => {
  it.each([0, 201])("잘못된 페이지 크기 %i는 읽기 전에 거부한다", (limit) => {
    const memory = new InMemoryFirestore();
    expect(() => createFirebaseNotificationHouseholdPurgeApplication(memory as unknown as Firestore, limit))
      .toThrow("INVALID_NOTIFICATION_PURGE_PAGE_SIZE");
    expect(memory.transactionReads()).toEqual([]);
  });

  it.each([1, 2, 3, 5, 7])("기존 형식 커서로 재개하며 %i건씩 다른 가구와 다음 페이지를 보존한다", async (limit) => {
    const memory = new InMemoryFirestore();
    const database = memory as unknown as Firestore;
    const records = paths.flatMap(([kind, path]) =>
      ["a", "한:글%", "\uE000", "👨‍👩‍👧"].map(id => ({ kind, path: `${path}/${id}` })));
    for (const row of [...records].reverse()) memory.seed(row.path, { householdId: scope.householdId });
    const other = paths.map(([, path]) => path === preferences
      ? "households/other/notificationRecipientPreferences/a" : `${path}/other`);
    for (const path of other) memory.seed(path, { householdId: "other" });
    let checkpoint = "DATA:START";
    for (let from = 0; from < records.length; from += limit) {
      const input = { ...scope, checkpoint };
      const run = () => createFirebaseNotificationHouseholdPurgeApplication(database, limit).purgeHouseholdData(actor, input);
      const page = await run();
      expect(await run()).toEqual(page);
      const removed = records.slice(from, from + limit);
      expect(page).toMatchObject({ checkpoint, deletedCount: removed.length });
      expect(records.filter(row => memory.has(row.path))).toEqual(records.slice(from + limit));
      expect(other.every(path => memory.has(path))).toBe(true);
      if (from + limit >= records.length) {
        expect(page.kind).toBe("PurgeCompleted");
      } else {
        const last = removed.at(-1)!;
        checkpoint = `DATA:AFTER:${last.kind}:${encodeURIComponent(last.path)}`;
        expect(page).toMatchObject({ kind: "PageProcessed", nextCheckpoint: checkpoint });
      }
    }
  });

  it.each([100, 200])("%i건과 다음 한 건이 확보되면 이후 컬렉션은 조회하지 않는다", async (limit) => {
    const memory = new InMemoryFirestore();
    for (let i = 0; i < limit; i++) memory.seed("notificationDeliveries/" + i, { householdId: scope.householdId });
    memory.seed(preferences + "/member", {});
    memory.seed(preferences + "/second", {});
    const querySizes: number[] = [];
    const runTransaction = memory.runTransaction.bind(memory);
    memory.runTransaction = operation => runTransaction(async transaction => {
      const get = transaction.get.bind(transaction);
      transaction.get = async target => {
        const snapshot = await get(target);
        if ("docs" in snapshot) querySizes.push(snapshot.size);
        return snapshot;
      };
      return operation(transaction);
    });
    memory.seed("notificationEndpoints/fid", { householdId: scope.householdId });
    const app = createFirebaseNotificationHouseholdPurgeApplication(memory as unknown as Firestore, limit);
    const page = await app.purgeHouseholdData(actor, { ...scope, checkpoint: "DATA:START" });
    expect(page).toMatchObject({ kind: "PageProcessed", deletedCount: limit });
    expect(memory.transactionReads().filter(read => read.kind === "query").map(read => read.path))
      .toEqual(["notificationDeliveries", preferences]);
    expect(querySizes).toEqual([limit, 1]);
    expect(memory.has(preferences + "/member")).toBe(true);
    expect(memory.has(preferences + "/second")).toBe(true);
    expect(memory.has("notificationEndpoints/fid")).toBe(true);
  });
});
