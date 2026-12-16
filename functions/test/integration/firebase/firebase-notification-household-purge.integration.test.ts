import { randomUUID } from "node:crypto";
import { deleteApp, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { describe, expect, it } from "vitest";
import { createFirebaseNotificationHouseholdPurgeApplication } from "../../../src/adapters/firebase/notifications/firebaseNotificationHouseholdPurgeStore";

const suite = process.env.FIRESTORE_EMULATOR_HOST ? describe : describe.skip;

suite("[PUSH-013] 가구 알림 삭제의 Firestore 페이지 경계", () => {
  it("문서 ID의 서버 정렬을 그대로 따라 한글·개인 사용 문자·이모지 사이에서 재개한다", async () => {
    const app = initializeApp({ projectId: "demo-notification-purge" }, "notification-purge");
    try {
      const db = getFirestore(app);
      const householdId = randomUUID();
      const scope = { householdId, processId: "purge" };
      const actor = { systemRef: "purge", capabilities: ["householdLifecycle:purge" as const] };
      const delivery = db.collection("notificationDeliveries");
      const other = delivery.doc(`${householdId}-other`);
      const batch = db.batch();
      for (const id of ["👨‍👩‍👧", "\uE000", "한:글%", "a"]) {
        batch.set(delivery.doc(`${householdId}-${id}`), { householdId });
      }
      batch.set(other, { householdId: "other" });
      await batch.commit();

      const ordered = delivery.where("householdId", "==", householdId).orderBy("__name__");
      const initial = (await ordered.get()).docs;
      expect(initial).toHaveLength(4);
      const run = (checkpoint: string) => createFirebaseNotificationHouseholdPurgeApplication(db, 3)
        .purgeHouseholdData(actor, { ...scope, checkpoint });
      const checkpoint = `DATA:AFTER:delivery:${encodeURIComponent(initial[2].ref.path)}`;
      const first = await run("DATA:START");
      expect(first).toMatchObject({ kind: "PageProcessed", deletedCount: 3, nextCheckpoint: checkpoint });
      expect(await run("DATA:START")).toEqual(first);
      expect((await ordered.get()).docs.map(doc => doc.id)).toEqual([initial[3].id]);
      const last = await run(checkpoint);
      expect(last).toMatchObject({ kind: "PurgeCompleted", deletedCount: 1 });
      expect(await run(checkpoint)).toEqual(last);
      expect((await ordered.get()).empty).toBe(true);
      expect((await other.get()).data()).toEqual({ householdId: "other" });
    } finally {
      await deleteApp(app);
    }
  });
});
