import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import { deleteApp, initializeApp, type App } from "firebase-admin/app";
import {
  Timestamp,
  getFirestore,
  type Firestore,
} from "firebase-admin/firestore";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { FirebaseMobileEndpointRegistrationStore } from "../../../src/adapters/firebase/notifications/firebaseMobileEndpointRegistrationStore";
import { FirebaseDeliveryAssuranceStore } from "../../../src/adapters/firebase/notifications/firebaseNotificationDeliveryAdapters";
import { FirebaseNotificationMemberCleanupStore } from "../../../src/adapters/firebase/notifications/firebaseNotificationMemberCleanupStore";
import { FirebaseTransactionalOutbox } from "../../../src/adapters/firebase/outbox/firebaseTransactionalOutbox";
import { FirebaseScheduledJobExecutionRepository } from "../../../src/adapters/firebase/operations/firebaseScheduledJobStores";

const PROJECT_ID = "demo-household-account-firestore-ttl";
const NOW = "2026-07-21T09:00:00.000Z";
const execFileAsync = promisify(execFile);
const describeWithFirestoreEmulator = process.env.FIRESTORE_EMULATOR_HOST
  ? describe
  : describe.skip;

let app: App;
let database: Firestore;

async function clearEmulator(): Promise<void> {
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  if (host === undefined) return;
  const response = await fetch(
    `http://${host}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`,
    { method: "DELETE" },
  );
  if (!response.ok) {
    throw new Error(`Firestore emulator clear failed: ${response.status}`);
  }
}

function endpoint(status: "active" | "inactive") {
  return {
    endpointId: "endpoint-1",
    fid: "fid-1",
    householdId: "household-1",
    memberId: "member-1",
    platform: "android" as const,
    status,
    registrationId: "registration-1",
    registrationVersion: 1,
    bindingVersion: 1,
    deviceInfo: {},
    registeredAt: NOW,
    lastConfirmedAt: NOW,
    ...(status === "inactive"
      ? {
          inactiveAt: NOW,
          expiresAt: "2026-08-20T09:00:00.000Z",
        }
      : {}),
  };
}

async function memberRemovalEvent() {
  const eventId = "remove-member";
  const reference = database.collection("outboxEvents").doc(eventId);
  await database.runTransaction(async transaction => {
    new FirebaseTransactionalOutbox(database).append(transaction, {
      eventId, eventType: "HouseholdMemberRemoved.v1", householdId: "household-1",
      aggregateId: "member-1", aggregateVersion: 2, occurredAt: NOW,
      correlationId: eventId, causationId: eventId,
      payload: { householdId: "household-1", memberId: "member-1", membershipVersion: 2 },
    });
  });
  const snapshot = await reference.get();
  const { consumeNotificationOutbox } = await import("../../../src/bootstrap/firebaseNotificationOutbox");
  const runtime = (await import("../../../src/config")).db;
  // 운영 저장 경계가 트리거 원본과 같은 프로젝트·문서 버전을 읽는지 확인합니다.
  const loaded = await runtime.doc(reference.path).get();
  expect(loaded.ref.isEqual(reference)).toBe(true);
  expect(loaded.createTime?.isEqual(snapshot.createTime!)).toBe(true);
  expect(loaded.data()).toEqual(snapshot.data());
  const run = () => consumeNotificationOutbox.run({
    data: snapshot, params: { eventId },
  } as Parameters<typeof consumeNotificationOutbox.run>[0]);
  return { reference, run };
}

async function runBackfill(args: readonly string[]) {
  const script = new URL(
    "../../../scripts/backfill-firestore-ttl.mjs",
    import.meta.url,
  );
  const result = await execFileAsync(process.execPath, [fileURLToPath(script), ...args], {
    cwd: fileURLToPath(new URL("../../..", import.meta.url)),
    env: process.env,
  });
  return result.stdout
    .trim()
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describeWithFirestoreEmulator("Firestore TTL adapter boundary", () => {
  beforeAll(() => {
    app = initializeApp({ projectId: PROJECT_ID }, `firestore-ttl-${Date.now()}`);
    database = getFirestore(app);
  });

  beforeEach(clearEmulator);

  afterAll(async () => {
    if (app !== undefined) await deleteApp(app);
  });

  it("[T-PUSH-007] 정리 완료 기록이 사라져도 이전 가구원 제거 이벤트는 재등록된 설치를 삭제하지 않는다", async () => {
    const old = database.doc("notificationEndpoints/endpoint-1");
    const other = database.doc("notificationEndpoints/endpoint-2");
    await old.set(endpoint("active"));
    await other.set({ ...endpoint("active"), memberId: "member-2" });
    const original = await memberRemovalEvent();
    await original.run();
    expect((await old.get()).exists).toBe(false);
    const receipts = database.collection("notificationMemberCleanupReceipts");
    const [receipt] = (await receipts.get()).docs;
    expect(receipt.get("removedEndpointCount")).toBe(1);
    expect(receipt.get("expiresAt").toMillis() - Date.parse(receipt.get("terminalAt"))).toBe(30 * 86_400_000);
    const confirmed = "2026-09-01T09:00:00.000Z";
    const renewed = { ...endpoint("active"), registrationId: "new-registration", registeredAt: confirmed };
    await old.set({ ...renewed, lastConfirmedAt: confirmed });
    await original.reference.delete();
    await (await memberRemovalEvent()).run();
    expect((await receipts.get()).docs[0].data()).toEqual(receipt.data());

    await receipt.ref.delete();
    await original.reference.delete();
    const timestamp = database.doc("notificationEndpoints/timestamp");
    const legacy = database.doc("notificationEndpoints/legacy");
    await timestamp.set({ ...renewed, lastConfirmedAt: Timestamp.fromDate(new Date(confirmed)) });
    await legacy.set({ ...renewed, lastConfirmedAt: null });
    await (await memberRemovalEvent()).run();
    for (const reference of [old, timestamp, legacy, other]) expect((await reference.get()).exists).toBe(true);
    await database.doc("households/household-1/members/member-1").set({ status: "active", removedAt: NOW });
    const active = await new FirebaseDeliveryAssuranceStore(database).listEndpoints("household-1");
    expect(active.filter(row => row.memberId === "member-1").map(row => row.endpointId).sort())
      .toEqual(["endpoint-1", "legacy", "timestamp"]);
    expect((await receipts.get()).docs[0].get("removedEndpointCount")).toBe(0);
    expect((await database.collection("notificationDeliveries").get()).empty).toBe(true);
  });

  it("[T-PUSH-007] 삭제된 원본의 지연 트리거는 정리 기록이나 Outbox 문서를 다시 만들지 않는다", async () => {
    const original = await memberRemovalEvent();
    await original.reference.delete();
    await original.run();
    expect((await original.reference.get()).exists).toBe(false);
    expect((await database.collection("notificationMemberCleanupReceipts").get()).empty).toBe(true);
    const replacement = await memberRemovalEvent();
    const before = await replacement.reference.get();
    await original.run();
    expect((await replacement.reference.get()).data()).toEqual(before.data());
    expect((await database.collection("notificationMemberCleanupReceipts").get()).empty).toBe(true);
  });

  it.each([false, true])("[T-PUSH-007] 정리와 완료 기록 사이에 삭제된 원본을 되살리거나 교체 문서를 덮지 않는다 (교체 %s)", async replace => {
    const original = await memberRemovalEvent();
    const store = FirebaseNotificationMemberCleanupStore.prototype;
    const cleanup = store.cleanupMemberEndpoints;
    const observed = vi.spyOn(store, "cleanupMemberEndpoints").mockImplementationOnce(async function (
      this: FirebaseNotificationMemberCleanupStore, ...args
    ) {
      const result = await cleanup.call(this, ...args);
      await original.reference.delete();
      if (replace) await memberRemovalEvent();
      return result;
    });
    try {
      // Firestore는 삭제 시 NOT_FOUND, 버전 불일치 시 FAILED_PRECONDITION을 반환합니다.
      await expect(original.run()).rejects.toMatchObject({ code: expect.toBeOneOf([5, 9]) });
      await original.run();
      expect(observed).toHaveBeenCalledTimes(1);
      const after = await original.reference.get();
      expect(after.exists).toBe(replace);
      if (replace) expect(after.get("notificationConsumerProcessedAt")).toBeUndefined();
    } finally {
      observed.mockRestore();
    }
  });

  it("inactive endpoint TTL은 Timestamp이고 재활성화하면 과거 TTL을 제거한다", async () => {
    const store = new FirebaseMobileEndpointRegistrationStore(database);
    await store.runForEndpoint("endpoint-1", async (transaction) => {
      await transaction.save(endpoint("inactive"));
    });

    const reference = database.collection("notificationEndpoints").doc("endpoint-1");
    expect((await reference.get()).data()?.expiresAt).toBeInstanceOf(Timestamp);

    await store.runForEndpoint("endpoint-1", async (transaction) => {
      await transaction.save(endpoint("active"));
    });
    expect((await reference.get()).data()).not.toHaveProperty("expiresAt");
    expect((await reference.get()).data()).not.toHaveProperty("inactiveAt");
  });

  it("완료 JobRun만 terminal 기준 Timestamp TTL을 갖고 실패 기록은 보존한다", async () => {
    const repository = new FirebaseScheduledJobExecutionRepository(
      database,
      () => NOW,
    );
    const base = {
      jobName: "daily-job",
      executionKey: "2026-07-21",
      targets: [],
      totals: { target: 0, succeeded: 0, skipped: 0, failed: 0 },
    } as const;
    for (const [runId, status] of [["complete", "COMPLETE"], ["failed", "FAILED"]] as const) {
      await repository.saveRun({
        ...base, runId, status: "RUNNING",
        lease: { ownerId: "worker", token: runId, attempt: 1,
          expiresAt: new Date(Date.parse(NOW) + 60_000).toISOString() },
      });
      await repository.completeRun(
        { ...base, runId, status },
        { ...base, runId, status, failures: [], startedAt: NOW, finishedAt: NOW },
        runId,
      );
    }

    const runs = database
      .collection("operations")
      .doc("runtime")
      .collection("scheduledJobRuns");
    expect((await runs.doc("complete").get()).data()?.expiresAt).toBeInstanceOf(
      Timestamp,
    );
    expect((await runs.doc("failed").get()).data()).not.toHaveProperty(
      "expiresAt",
    );
  });

  it("terminal 알림 Inbox·Intent·Delivery는 같은 Domain ISO를 Timestamp로 저장한다", async () => {
    const store = new FirebaseDeliveryAssuranceStore(database);
    const terminalAt = NOW;
    const expiresAt = "2026-08-20T09:00:00.000Z";
    await store.runAcceptance("event-1", async (transaction) => {
      await transaction.saveIntent({
        intentId: "intent-1",
        eventId: "event-1",
        householdId: "household-1",
        status: "terminal",
        terminalAt,
        expiresAt,
      });
      await transaction.saveDeliveries([
        {
          deliveryId: "delivery-1",
          intentId: "intent-1",
          eventId: "event-1",
          householdId: "household-1",
          recipientMemberId: "member-1",
          endpointId: "endpoint-1",
          payload: {
            payloadVersion: "notification-payload.v1",
            type: "expense-created",
            clickTarget: "expense-edit",
            expenseId: "expense-1",
          },
          expectedRegistrationVersion: 1,
          expectedBindingVersion: 1,
          status: "delivered",
          providerAttemptCount: 1,
          terminalAt,
          expiresAt,
        },
      ]);
      await transaction.saveInbox({
        eventId: "event-1",
        status: "terminal",
        intentId: "intent-1",
        deliveryIds: ["delivery-1"],
        terminalAt,
        expiresAt,
      });
    });

    for (const collection of [
      "notificationInboxes",
      "notificationIntents",
      "notificationDeliveries",
    ]) {
      const snapshot = await database.collection(collection).get();
      expect(snapshot.size).toBe(1);
      expect(snapshot.docs[0].data().expiresAt).toBeInstanceOf(Timestamp);
    }
    await expect(store.readInbox("event-1")).resolves.toMatchObject({
      terminalAt,
      expiresAt,
    });
  });

  it("dry-run plan hash로 승인된 legacy ISO 문자열만 Timestamp로 변환한다", async () => {
    const reference = database.collection("notificationDeliveries").doc("legacy");
    await reference.set({ expiresAt: "2026-08-20T09:00:00.000Z" });

    const [plan] = await runBackfill([
      "--project",
      PROJECT_ID,
      "--group",
      "notificationDeliveries",
    ]);
    expect(plan).toMatchObject({
      mode: "DRY_RUN",
      projectId: PROJECT_ID,
      convertibleCount: 1,
      invalidCount: 0,
    });
    expect(typeof plan.planHash).toBe("string");
    expect((await reference.get()).data()?.expiresAt).toBe(
      "2026-08-20T09:00:00.000Z",
    );

    await runBackfill([
      "--project",
      PROJECT_ID,
      "--group",
      "notificationDeliveries",
      "--apply",
      "--confirm-project",
      PROJECT_ID,
      "--expected-plan-hash",
      String(plan.planHash),
    ]);
    expect((await reference.get()).data()?.expiresAt).toBeInstanceOf(Timestamp);
  }, 30_000);
});
