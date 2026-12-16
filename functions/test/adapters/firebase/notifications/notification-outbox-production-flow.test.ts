import { categoryCatalogDocument } from "../../../support/category-catalog-document";
import type * as firestore from "firebase-admin/firestore";
import type { Messaging } from "firebase-admin/messaging";
import { describe, expect, it, vi } from "vitest";
import { InMemoryFirestore } from "../../../support/in-memory-firestore";
import { seedLedgerWriter } from "../../../support/ledger-writer";
import { FirebaseCaptureLedgerPersistence } from "../../../../src/adapters/firebase/payment-capture/firebaseCaptureLedgerPersistence";
import { FirebaseDeliveryAssuranceStore, FirebaseDeliveryMembershipQuery, FirebaseFidDeliveryProvider } from "../../../../src/adapters/firebase/notifications/firebaseNotificationDeliveryAdapters";
import { FirebaseNotificationMemberCleanupStore } from "../../../../src/adapters/firebase/notifications/firebaseNotificationMemberCleanupStore";
import { createFirebaseNotificationHouseholdPurgeApplication } from "../../../../src/adapters/firebase/notifications/firebaseNotificationHouseholdPurgeStore";
import { createDeliveryAssuranceApplication } from "../../../../src/contexts/notifications/application/deliveryAssuranceApplication";
import { createNotificationOutboxDispatchApplication } from "../../../../src/contexts/notifications/application/notificationOutboxDispatchApplication";
import { createNotificationTargetPlanner } from "../../../../src/contexts/notifications/public";
import { reconcileInterruptedNotificationDeliveries, FirebaseLegacyShortcutNotificationGuard } from "../../../../src/adapters/firebase/notifications/firebaseNotificationReconciliation";
import { createHash } from "node:crypto";
import { createLedgerHouseholdCommandHandlers } from "../../../../src/bootstrap/commands/ledgerHouseholdCommandHandlers";
import { FirebaseRecurringFinanceUnitOfWork } from "../../../../src/adapters/firebase/recurring/firebaseRecurringFinanceUnitOfWork";
import { createRecurringSchedulerWorkflowApplication } from "../../../../src/contexts/household-finance/recurring/application/recurringSchedulerWorkflowApplication";

const now = "2026-09-06T01:00:00.000Z";
function setup() {
  const memory = new InMemoryFirestore();
  const database = memory as unknown as firestore.Firestore;
  const endpoint = { householdId: "house", memberId: "member", fid: "fid", platform: "ios-pwa", status: "active", registrationId: "registration", registrationVersion: 1, bindingVersion: 1, deviceInfo: {}, registeredAt: "2026-09-01T00:00:00.000Z", lastConfirmedAt: "2026-09-01T00:00:00.000Z" };
  memory.seed("notificationEndpoints/endpoint", endpoint);
  memory.seed("households/house/members/member", { lifecycleState: "active" });
  const store = new FirebaseDeliveryAssuranceStore(database);
  const send = vi.fn(async (_message: unknown) => "provider-message");
  const membership = new FirebaseDeliveryMembershipQuery(database);
  const delivery = createDeliveryAssuranceApplication(createNotificationTargetPlanner(), membership, store, new FirebaseFidDeliveryProvider({ send } as unknown as Messaging), { now: () => now });
  const memberRemoval = new FirebaseNotificationMemberCleanupStore(database);
  return { memory, database, endpoint, store, send, delivery, membership, dispatcher: createNotificationOutboxDispatchApplication({ delivery, memberRemoval }) };
}
function event(eventType = "TransactionRecorded.v1") {
  return { eventId: `event-${eventType}`, eventType, householdId: "house", occurredAt: now, aggregateId: "transaction", payload: { transactionId: "transaction", creatorMemberId: "member", originChannel: "ios-shortcut" } };
}

describe("Notifications 실제 Outbox dispatch와 Firebase 전달 저장소", () => {
  it("[PUSH-004][PUSH-010] 수신 대상이 없는 이벤트를 재전달해도 최초 결과를 돌려준다", async () => {
    const subject = setup();
    // 수신자 탐색이 필요 없는 경우에는 별도 조회 없이 원자적인 접수만으로 처리합니다.
    vi.spyOn(subject.store, "readInbox").mockRejectedValue(new Error("사전 조회 실패"));
    const input = { ...event(), payload: { ...event().payload, originChannel: "android-notification" } };
    const first = await subject.dispatcher.consume(input);
    expect(first).toMatchObject({ kind: "NoTarget", status: "rejected" });
    expect(await subject.dispatcher.consume(input)).toEqual(first);
    expect(subject.send).not.toHaveBeenCalled();
  });

  it("[PUSH-004] 지정 카드 수신과 관계없는 기기의 멤버 조회 장애가 아이폰 전송을 막지 않는다", async () => {
    const subject = setup();
    subject.memory.seed("notificationEndpoints/unrelated", { ...subject.endpoint, memberId: "other" });
    const status = subject.membership.status.bind(subject.membership);
    vi.spyOn(subject.membership, "status").mockImplementation((household, member) =>
      member === "other" ? Promise.resolve("unavailable") : status(household, member));
    const result = await subject.dispatcher.consume({ ...event(), payload: {
      transactionId: "transaction", originChannel: "android-notification", creatorMemberId: "sender", cardRecipientMemberId: "member",
    } });
    expect(result).toMatchObject({ kind: "Completed", status: "succeeded" });
    expect(subject.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ fid: "fid" }));
  });

  it("[PUSH-004] 개인 알림은 다른 가구원의 손상된 기기를 읽지 않고 대상의 여러 설치에 전달한다", async () => {
    const subject = setup();
    subject.memory.seed("notificationEndpoints/another", { ...subject.endpoint, fid: "second" });
    subject.memory.seed("notificationEndpoints/invalid", { householdId: "house", memberId: "unrelated" });
    subject.memory.seed("notificationEndpoints/other-house", { ...subject.endpoint, householdId: "another", fid: "unrelated" });
    expect(await subject.dispatcher.consume(event())).toMatchObject({ kind: "Completed", status: "succeeded" });
    expect(subject.send).toHaveBeenCalledTimes(2);
    expect(subject.send).toHaveBeenCalledWith(expect.objectContaining({ fid: "fid" }));
    expect(subject.send).toHaveBeenCalledWith(expect.objectContaining({ fid: "second" }));
  });

  it.each([
    [404, "UNREGISTERED", "inactive", "permanent-failure"],
    [404, "NOT_FOUND", "active", "contract-failure"],
    [503, "UNREGISTERED", "active", "failed"],
  ])("[PUSH-008] FCM %i %s에서 실제 오류 근거로만 설치 상태를 결정한다", async (status, errorCode, state, delivery) => {
    const subject = setup();
    subject.send.mockRejectedValueOnce({
      code: "messaging/installation-id-not-registered",
      message: "UNREGISTERED",
      httpResponse: { status, data: { error: { details: [
        { "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", errorCode },
      ] } } },
    });
    await subject.dispatcher.consume(event());
    expect(subject.memory.document("notificationEndpoints/endpoint")?.status).toBe(state);
    expect(subject.memory.documentsInCollection("notificationDeliveries")[0].value.status).toBe(delivery);
    expect(subject.send).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["지정 카드", "국민", "1234", "sender", true],
    ["다른 번호", "국민", "5678", "sender", false],
    ["일부만 일치", "국민", "1***", "sender", false],
    ["번호 없음", "국민", undefined, "sender", false],
    ["다른 카드사", "삼성", "1234", "sender", false],
    ["다른 수집자", "국민", "1234", "other", false],
  ] as const)("[PUSH-004] Android 승인 %s의 아이폰 지출 편집 알림과 중복 수신", async (_case, companyLabel, maskedToken, creatorMemberId, shouldSend) => {
    const subject = setup();
    subject.memory.seed("households/house/notificationRecipientPreferences/sender", { androidCardRecipients: { "국민:1234": "member" } });
    subject.memory.seed("households/house/members/sender", { lifecycleState: "active" });
    subject.memory.seed("households/house/members/other", { lifecycleState: "active" });
    for (const [id, memberId, platform] of [["android", "member", "android"], ["other-ios", "other", "ios-pwa"]]) {
      subject.memory.seed(`notificationEndpoints/${id}`, { ...subject.endpoint, fid: id, memberId, platform });
    }
    const persistence = new FirebaseCaptureLedgerPersistence(subject.database);
    const approval = { householdId: "house", downstreamKey: "approval", branch: {
      observationId: "observation", originChannel: "android-notification" as const, creatorMemberId, sourceType: "kb-card" as const,
      parser: { parserId: "kb-card", parserVersion: "1" }, rawPayloadHash: "sha256:approval",
      occurredAt: now, accountingDate: "2026-09-06", amountInWon: 12000, originalMerchant: "가게", merchant: "가게",
      categoryId: "etc", memo: "", cardEvidence: { companyLabel, maskedToken },
    } };
    const saved = await persistence.recordApproval(approval);
    if (saved.kind !== "recorded") throw new Error("승인이 등록되어야 합니다.");
    expect(saved.quickEditSnapshot?.amountInWon).toBe(12000);
    await persistence.recordApproval({ ...approval, downstreamKey: "duplicate" });
    const events = subject.memory.documentsInCollection("outboxEvents");
    expect(events).toHaveLength(1);
    const raw = events[0].value;
    const recorded = { ...event(), eventId: String(raw.eventId), payload: raw.payload as Record<string, unknown> };
    await subject.dispatcher.consume(recorded);
    await subject.dispatcher.consume(recorded);
    expect(subject.send).toHaveBeenCalledTimes(shouldSend ? 1 : 0);
    if (shouldSend) expect(subject.send).toHaveBeenCalledWith(expect.objectContaining({
      notification: { title: "가게 12,000원 결제" },
      fid: "fid", data: expect.objectContaining({ clickTarget: "expense-edit", expenseId: saved.transactionId }),
    }));
  });

  it.each(["TransactionRecorded.v1", "CaptureDuplicateObserved.v1"])("%s의 실제 FCM 실패는 성공으로 집계하지 않는다", async (type) => {
    const subject = setup();
    subject.send.mockRejectedValueOnce({ code: "messaging/server-unavailable" });
    await expect(subject.dispatcher.consume(event(type))).resolves.toMatchObject({
      kind: "Completed", status: "failed",
    });
    expect(subject.send).toHaveBeenCalledTimes(1);
  });

  it.each(["expense", "income", "monthly", "recurring"])("[PUSH-004] 실제 %s 생성 Outbox는 creator/channel을 보존하고 정상 NoTarget으로 끝난다", async (mode) => {
    const subject = setup();
    const endpoints = vi.spyOn(subject.store, "listEndpoints");
    const memberships = vi.spyOn(subject.membership, "status");
    subject.memory.seed("households/house/categoryCatalog/current", categoryCatalogDocument("house", [{ categoryId: "etc" }]));
    if (mode === "recurring") {
      subject.memory.seed("households/house", { lifecycleState: "active" });
      subject.memory.seed("households/house/recurringPlans/plan", {
        householdId: "house", planId: "plan", merchant: "정기", categoryId: "etc",
        amountInWon: 1000, dayOfMonth: 1, creatorMemberId: "member",
        firstApplicableMonth: "2026-09", active: true, lifecycleState: "active", version: 1,
      });
      const application = createRecurringSchedulerWorkflowApplication({
        unitOfWork: new FirebaseRecurringFinanceUnitOfWork(subject.database),
        clock: { now: () => now, localDate: () => "2026-09-06" },
        ids: { transactionId: key => `ledger-${key}`, eventId: (key, type) => `${key}-${type}` },
      });
      expect(await application.processMonth({
        actor: { kind: "system", capabilities: ["recurring.process"] },
        householdId: "house", planId: "plan", targetMonth: "2026-09",
      })).toMatchObject({ kind: "created" });
    } else {
      const command = mode === "monthly" ? "ledger.record-manual-monthly-split.v1" : "ledger.record-manual-transaction.v1";
      seedLedgerWriter(subject.memory, "house");
      await createLedgerHouseholdCommandHandlers(subject.database).get(command)!.execute({
        principalUid: "uid", requestedAt: now,
        actor: { principalUid: "uid", householdId: "house", actingMemberId: "member", capabilities: ["household.write"] },
        envelope: { contractVersion: "household-command.v1", command, commandId: mode, idempotencyKey: mode, householdId: "house", payload: {
          transactionType: mode === "income" ? "income" : "expense", merchant: "수동",
          itemName: "수입", amountInWon: 1000, categoryId: "etc", accountingDate: "2026-09-06",
          ...(mode === "monthly" ? { months: 2 } : {}),
        } },
      });
    }
    const outbox = subject.memory.documentsInCollection("outboxEvents")
      .filter(row => row.value.eventType === "TransactionRecorded");
    expect(outbox.length).toBeGreaterThan(0);
    for (const row of outbox) {
      const payload = row.value.payload as Record<string, unknown>;
      expect(payload).toMatchObject({
        creatorMemberId: "member", originChannel: mode === "recurring" ? "recurring" : mode === "monthly" ? "system" : "web-manual",
      });
      const result = await subject.dispatcher.consume({
        eventId: row.value.eventId as string, eventType: "TransactionRecorded.v1",
        householdId: "house", occurredAt: now, aggregateId: row.value.aggregateId as string, payload,
      });
      expect(result).toMatchObject({ kind: "NoTarget", status: "rejected" });
    }
    expect(subject.memory.documentsInCollection("notificationDeliveries")).toEqual([]);
    expect(subject.send).not.toHaveBeenCalled();
    expect(endpoints).not.toHaveBeenCalled();
    expect(memberships).not.toHaveBeenCalled();
  });

  it.each(["android-notification", "web-manual", "recurring", "system", "unknown-channel"])(
    "%s 채널의 비전송 판정은 수신자 저장소 장애와 독립적이다",
    async (originChannel) => {
      const subject = setup();
      const endpoints = vi.spyOn(subject.store, "listEndpoints").mockRejectedValue(new Error("endpoint unavailable"));
      const memberships = vi.spyOn(subject.membership, "status").mockResolvedValue("unavailable");
      const result = await subject.dispatcher.consume({ ...event(), payload: { ...event().payload, originChannel } });
      expect(result).toMatchObject(originChannel === "unknown-channel"
        ? { kind: "ContractFailure", code: "UNKNOWN_ORIGIN_CHANNEL" }
        : { kind: "NoTarget" });
      expect(endpoints).not.toHaveBeenCalled();
      expect(memberships).not.toHaveBeenCalled();
      expect(subject.send).not.toHaveBeenCalled();
      expect(await subject.delivery.getInboxStatus(event().eventId)).toMatchObject({ status: "terminal" });
    },
  );

  it("[PUSH-013] 같은 소유 근거는 페이지당 한 번만 읽고 이벤트 우선순위와 가구 경계를 지킨다", async () => {
    const { database, memory } = setup();
    const intentPath = "notificationIntents/" + createHash("sha256").update("shared").digest("hex");
    memory.seed(intentPath, { householdId: "house" });
    memory.seed("outboxEvents/foreign", { householdId: "other" });
    memory.seed("notificationInboxes/a", { eventId: "foreign", intentId: "shared" });
    memory.seed("notificationInboxes/b", { eventId: "foreign", intentId: "shared" });
    memory.seed("notificationInboxes/c", { eventId: "missing", intentId: "shared" });
    memory.seed("notificationInboxes/d", { householdId: "other", eventId: "skip" });
    memory.seed("notificationInboxes/e", { intentId: "shared" });
    const actor = { systemRef: "purge", capabilities: ["householdLifecycle:purge" as const] };
    const command = { householdId: "house", processId: "purge", checkpoint: "START" };
    const application = createFirebaseNotificationHouseholdPurgeApplication(database, 4);
    const page = await application.purgeHouseholdData(actor, command);
    expect(await application.purgeHouseholdData(actor, command)).toEqual(page);
    const paths = memory.transactionReads().map(read => read.path);
    expect(paths.filter(path => path === intentPath)).toHaveLength(1);
    expect(paths.filter(path => path.startsWith("outboxEvents/")).sort()).toEqual(["outboxEvents/foreign", "outboxEvents/missing"]);
    expect(memory.document("notificationInboxes/c")?.householdId).toBe("house");
    expect(memory.document("notificationInboxes/d")?.householdId).toBe("other");
    for (const id of ["a", "b", "e"]) expect(memory.document("notificationInboxes/" + id)?.householdId).toBeUndefined();
  });

  it("[PUSH-013] legacy Inbox 소유를 durable page로 보완하고 근거가 없는 Inbox는 삭제 전에 실패한다", async () => {
    const subject = setup();
    subject.memory.seed("notificationInboxes/legacy", { eventId: "legacy-event", status: "terminal" });
    subject.memory.seed("outboxEvents/legacy-event", { householdId: "house" });
    const actor = { systemRef: "purge", capabilities: ["householdLifecycle:purge" as const] };
    const command = { householdId: "house", processId: "legacy-purge", checkpoint: "START" };
    const application = createFirebaseNotificationHouseholdPurgeApplication(subject.database, 1);
    const page = await application.purgeHouseholdData(actor, command);
    expect(await application.purgeHouseholdData(actor, command)).toEqual(page);
    expect(subject.memory.document("notificationInboxes/legacy")).toMatchObject({ householdId: "house" });
    const unresolved = setup();
    unresolved.memory.seed("notificationInboxes/unresolved", { eventId: "missing-event", status: "terminal" });
    await expect(createFirebaseNotificationHouseholdPurgeApplication(unresolved.database, 1).purgeHouseholdData(actor, command)).rejects.toThrow("NOTIFICATION_LEGACY_OWNERSHIP_UNRESOLVED");
    expect(unresolved.memory.document("notificationInboxes/unresolved")).toEqual({ eventId: "missing-event", status: "terminal" });
    expect(unresolved.memory.documentsInCollection("households/house/notificationPurgeOwnershipReceipts")).toEqual([]);
  });
  it.each(["binding", "member", "preference"])("[PUSH-014] 멤버 확인 중 %s가 바뀌어도 마지막 원자 재검증에서 전송을 막는다", async (change) => {
    const subject = setup();
    const accepted = await subject.delivery.accept({ ...event(), eventType: "TransactionRecorded.v1", producer: "payment-capture.shortcut-ingestion", transactionId: "transaction", creatorMemberId: "member", originChannel: "ios-shortcut" });
    if (accepted.kind !== "Queued") throw new Error("EXPECTED_DELIVERY");
    vi.spyOn(subject.membership, "status").mockImplementation(async () => {
      if (change === "binding") subject.memory.seed("notificationEndpoints/endpoint", { ...subject.endpoint, bindingVersion: 2 });
      if (change === "member") subject.memory.seed("households/house/members/member", { lifecycleState: "removed" });
      if (change === "preference") subject.memory.seed("households/house/notificationRecipientPreferences/member", { pushDelivery: "disabled" });
      return "active";
    });
    await expect(subject.delivery.deliver(accepted.deliveryIds[0])).resolves.toMatchObject({ kind: "StaleTarget" });
    expect(subject.send).not.toHaveBeenCalled();
  });

  it("[PUSH-012] 복구 멤버의 옛 endpoint는 제외하고 제거 이후 재등록 endpoint만 허용한다", async () => {
    const subject = setup();
    subject.memory.seed("households/house/members/member", { lifecycleState: "active", removedAt: "2026-09-05T00:00:00.000Z" });
    expect(await subject.store.listEndpoints("house")).toEqual([]);
    subject.memory.seed("notificationEndpoints/endpoint", { ...subject.endpoint, lastConfirmedAt: "2026-09-06T00:00:00.000Z" });
    expect(await subject.store.listEndpoints("house")).toHaveLength(1);
  });

  it("[PUSH-011] 중단된 여러 기기는 함께 확인하고 최근 시도까지 끝나야 알림을 한 번 마감한다", async () => {
    const subject = setup();
    for (const fid of ["second", "third"]) subject.memory.seed("notificationEndpoints/" + fid, { ...subject.endpoint, fid });
    await subject.delivery.accept({ ...event(), eventType: "TransactionRecorded.v1", producer: "payment-capture.shortcut-ingestion", transactionId: "transaction", creatorMemberId: "member", originChannel: "ios-shortcut" });
    const deliveries = subject.memory.documentsInCollection("notificationDeliveries");
    expect(deliveries).toHaveLength(3);
    const old = "2026-09-06T00:55:00.000Z";
    deliveries.forEach((row, index) => subject.memory.seed(row.path, {
      ...row.value, status: "sending", createdAt: new Date(old), providerAttemptStartedAt: index === 2 ? now : old,
    }));
    const siblings = vi.spyOn(FirebaseDeliveryAssuranceStore.prototype, "listIntentDeliveries");
    const complete = vi.spyOn(FirebaseDeliveryAssuranceStore.prototype, "completeIntent");
    try {
      expect(await reconcileInterruptedNotificationDeliveries(subject.database, now)).toBe(2);
      expect(siblings).toHaveBeenCalledTimes(1);
      expect(complete).not.toHaveBeenCalled();
      expect(await reconcileInterruptedNotificationDeliveries(subject.database, "2026-09-06T01:04:00.000Z")).toBe(1);
      expect(siblings).toHaveBeenCalledTimes(2);
      expect(complete).toHaveBeenCalledTimes(1);
      expect((await subject.store.readInbox(event().eventId))?.status).toBe("terminal");
      expect(subject.memory.documentsInCollection("outboxEvents")).toHaveLength(3);
      expect(subject.send).not.toHaveBeenCalled();
    } finally {
      siblings.mockRestore();
      complete.mockRestore();
    }
  });

  it("[PUSH-011] 중단 sending을 terminal과 유한 TTL로 마감하고 runner 재실행에도 provider를 호출하지 않는다", async () => {
    const subject = setup();
    const accepted = await subject.delivery.accept({ ...event(), eventType: "TransactionRecorded.v1", producer: "payment-capture.shortcut-ingestion", transactionId: "transaction", creatorMemberId: "member", originChannel: "ios-shortcut" });
    if (accepted.kind !== "Queued") throw new Error("EXPECTED_DELIVERY");
    const row = subject.memory.documentsInCollection("notificationDeliveries")[0];
    subject.memory.seed(row.path, { ...row.value, status: "sending", providerAttemptCount: 1, providerAttemptStartedAt: "2026-09-06T00:55:00.000Z", createdAt: new Date("2026-09-06T00:55:00.000Z") });
    expect(await reconcileInterruptedNotificationDeliveries(subject.database, now)).toBe(1);
    expect(await reconcileInterruptedNotificationDeliveries(subject.database, now)).toBe(0);
    expect(subject.memory.document(row.path)).toMatchObject({ status: "unknown-provider-outcome", providerAttemptCount: 1, expiresAt: expect.any(Date) });
    expect((await subject.store.readInbox(event().eventId))?.status).toBe("terminal");
    expect(subject.memory.documentsInCollection("outboxEvents")).toHaveLength(1);
    expect(subject.send).not.toHaveBeenCalled();
  });

  it("[PUSH-011] 구형 알림의 누락된 가구만 일괄 대조하고 원 이벤트가 없으면 보존한다", async () => {
    const subject = setup();
    const path = (id: string) => "shortcutNotificationInboxes/" + createHash("sha256").update(id).digest("hex");
    for (const eventId of ["a", "b", "c", "missing"]) {
      subject.memory.seed(path(eventId), {
        eventId, status: "in-progress", createdAt: new Date("2026-09-06T00:55:00.000Z"),
        ...(eventId === "c" ? { householdId: "own" } : {}),
      });
    }
    for (const id of ["a", "b"]) subject.memory.seed("outboxEvents/" + id, { householdId: id });
    const reads = vi.spyOn(subject.memory, "getAll");
    expect(await reconcileInterruptedNotificationDeliveries(subject.database, now)).toBe(3);
    expect(reads).toHaveBeenCalledTimes(1);
    const args = reads.mock.calls[0];
    expect(args.at(-1)).toEqual({ fieldMask: ["householdId"] });
    expect(args.slice(0, -1).map(ref => ref.id).sort()).toEqual(["a", "b", "missing"]);
    for (const id of ["a", "b", "c"]) expect(subject.memory.document(path(id))).toMatchObject({
      householdId: id === "c" ? "own" : id, status: "completed",
    });
    expect(subject.memory.document(path("missing"))?.status).toBe("in-progress");
    expect(subject.send).not.toHaveBeenCalled();
  });

  it.each([true, false])("[PUSH-011] Shortcut 복구 시 가구가 없을 때만 원 이벤트에서 찾는다 (가구 있음 %s)", async (hasHousehold) => {
    const subject = setup();
    const eventId = event().eventId;
    const path = `shortcutNotificationInboxes/${createHash("sha256").update(eventId).digest("hex")}`;
    subject.memory.seed(path, {
      eventId, status: "in-progress", createdAt: new Date("2026-09-06T00:55:00.000Z"),
      ...(hasHousehold ? { householdId: "house" } : {}),
    });
    subject.memory.seed(`outboxEvents/${eventId}`, { householdId: "house" });
    const collections = vi.spyOn(subject.memory, "collection");
    expect(await reconcileInterruptedNotificationDeliveries(subject.database, now)).toBe(1);
    expect(collections.mock.calls.filter(([name]) => name === "outboxEvents")).toHaveLength(hasHousehold ? 0 : 1);
    expect(subject.memory.document(path)).toMatchObject({ householdId: "house", status: "completed" });
    expect(subject.send).not.toHaveBeenCalled();
  });

  it("[PUSH-011] 이전 Shortcut in-progress는 새 delivery로 재전송하지 않고 만료 후 unknown으로 마감한다", async () => {
    const subject = setup();
    const path = `shortcutNotificationInboxes/${createHash("sha256").update(event().eventId).digest("hex")}`;
    subject.memory.seed(path, { eventId: event().eventId, status: "in-progress", createdAt: new Date("2026-09-06T00:59:00.000Z") });
    const guard = new FirebaseLegacyShortcutNotificationGuard(subject.database);
    await expect(guard.completion(event().eventId, "house", now)).rejects.toThrow("SHORTCUT_NOTIFICATION_IN_PROGRESS");
    await expect(guard.completion(event().eventId, "house", "2026-09-06T01:03:00.000Z")).resolves.toBe("failed");
    expect(subject.memory.document(path)).toMatchObject({ householdId: "house", status: "completed", outcome: "unknown-provider-outcome", expiresAt: expect.any(Date) });
    await guard.completion(event().eventId, "house", "2026-09-06T01:04:00.000Z");
    expect(subject.send).not.toHaveBeenCalled();
  });
  it.each(["TransactionRecorded.v1", "CaptureDuplicateObserved.v1"])("[IOS-008][IOS-009][PUSH-004] %s를 실제 provider까지 한 번 전달하고 receipt를 재생한다", async (type) => {
    const subject = setup();
    subject.memory.seed("households/house/ledgerTransactions/transaction", {
      householdId: "house", lifecycleState: "active", transactionType: "expense",
      merchant: "동네\n카페", amountInWon: 4700, originalMerchant: "원본 상호", memo: "개인 메모",
    });
    await expect(subject.dispatcher.consume(event(type))).resolves.toMatchObject({ kind: "Completed", status: "succeeded" });
    await subject.dispatcher.consume(event(type));
    expect(subject.send).toHaveBeenCalledTimes(1);
    const message = subject.send.mock.calls[0][0] as { notification: unknown };
    expect(message.notification).toStrictEqual({ title: "동네 카페 4,700원 결제" });
    expect(message).toMatchObject({
      fid: "fid",
      data: { expenseId: "transaction", payloadVersion: "notification-payload.v1" },
      webpush: { fcmOptions: { link: "/?edit=transaction" } },
    });
    const delivery = subject.memory.documentsInCollection("notificationDeliveries")[0].value;
    expect(delivery).toMatchObject({ status: "delivered", providerAttemptCount: 1, householdId: "house" });
    expect(JSON.stringify({ ...message, notification: undefined, delivery })).not.toMatch(/동네|4,?700|개인 메모|원본 상호/);
  });

  it("[PUSH-004] 긴 가맹점명만 제한하고 금액은 제목에 온전히 표시한다", async () => {
    const subject = setup();
    subject.memory.seed("households/house/ledgerTransactions/transaction", {
      householdId: "house", lifecycleState: "active", transactionType: "expense",
      merchant: "가".repeat(59) + "🍰점", amountInWon: 1234567,
    });
    await subject.dispatcher.consume(event());
    expect(subject.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      notification: { title: "가".repeat(59) + "🍰 1,234,567원 결제" },
    }));
  });

  it.each([
    { householdId: "other" }, { transactionType: "income" }, { lifecycleState: "deleted" },
    { lifecycleState: "superseded" }, { deletedAt: now }, { merchant: " " }, { amountInWon: 0 },
  ])("[PUSH-004] 유효한 지출 정보가 없으면 기본 문구를 유지한다 %j", async (change) => {
    const subject = setup();
    subject.memory.seed("households/house/ledgerTransactions/transaction", {
      householdId: "house", lifecycleState: "active", transactionType: "expense",
      merchant: "표시 금지", amountInWon: 5000, ...change,
    });
    await subject.dispatcher.consume(event());
    expect(subject.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      notification: { title: "가계부 알림", body: "새 지출 내역을 확인해 주세요." },
      data: expect.objectContaining({ expenseId: "transaction" }),
    }));
  });

  it("[PUSH-004] 미리보기 조회만 실패해도 편집 링크는 한 번 전송한다", async () => {
    const subject = setup();
    const read = subject.memory.document.bind(subject.memory);
    vi.spyOn(subject.memory, "document").mockImplementation(path => {
      if (path === "households/house/ledgerTransactions/transaction") throw new Error("unavailable");
      return read(path);
    });
    await subject.dispatcher.consume(event());
    await subject.dispatcher.consume(event());
    expect(subject.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      notification: { title: "가계부 알림", body: "새 지출 내역을 확인해 주세요." },
      webpush: expect.objectContaining({ fcmOptions: { link: "/?edit=transaction" } }),
    }));
  });

  it.each(["binding", "removed", "disabled", "logout"])("[PUSH-012][PUSH-014] 계획 뒤 %s 변경은 provider를 호출하지 않고 stale terminal로 끝난다", async (change) => {
    const subject = setup();
    const accepted = await subject.delivery.accept({ ...event(), eventType: "TransactionRecorded.v1", producer: "payment-capture.shortcut-ingestion", transactionId: "transaction", creatorMemberId: "member", originChannel: "ios-shortcut" });
    expect(accepted.kind).toBe("Queued");
    if (accepted.kind !== "Queued") throw new Error("EXPECTED_DELIVERY");
    if (change === "binding") subject.memory.seed("notificationEndpoints/endpoint", { ...subject.endpoint, bindingVersion: 2, memberId: "other" });
    if (change === "removed") subject.memory.seed("households/house/members/member", { lifecycleState: "removed" });
    if (change === "disabled") subject.memory.seed("households/house/notificationRecipientPreferences/member", { pushDelivery: "disabled" });
    if (change === "logout") subject.memory.remove("notificationEndpoints/endpoint");
    await expect(subject.delivery.deliver(accepted.deliveryIds[0])).resolves.toMatchObject({ kind: "StaleTarget" });
    expect(subject.send).not.toHaveBeenCalled();
    await subject.delivery.deliver(accepted.deliveryIds[0]);
    expect(subject.send).not.toHaveBeenCalled();
  });

  it("[PUSH-010][PUSH-004] 30일 전 Shortcut과 알 수 없는 채널은 provider·delivery 생성 없이 별도 terminal로 남긴다", async () => {
    const subject = setup();
    await expect(subject.dispatcher.consume({ ...event(), occurredAt: "2026-08-01T00:00:00.000Z" })).resolves.toMatchObject({ kind: "ExpiredEvent" });
    await expect(subject.dispatcher.consume({ ...event(), eventId: "unknown", payload: { ...event().payload, originChannel: "future-channel" } })).resolves.toMatchObject({ kind: "ContractFailure", code: "UNKNOWN_ORIGIN_CHANNEL" });
    expect(subject.send).not.toHaveBeenCalled();
    expect(subject.memory.documentsInCollection("notificationDeliveries")).toHaveLength(0);
  });

  it("[PUSH-012] 멤버 제거는 해당 endpoint만 삭제하며 지연 Event 뒤의 새 등록과 terminal 전달은 보존한다", async () => {
    const subject = setup();
    subject.memory.seed("notificationEndpoints/new", { ...subject.endpoint, lastConfirmedAt: "2026-09-06T02:00:00.000Z" });
    subject.memory.seed("notificationEndpoints/other", { ...subject.endpoint, memberId: "other" });
    subject.memory.seed("notificationDeliveries/terminal", { householdId: "house", status: "delivered" });
    const removal = { ...event("HouseholdMemberRemoved.v1"), payload: { memberId: "member" } };
    await subject.dispatcher.consume(removal);
    await subject.dispatcher.consume(removal);
    expect(subject.memory.has("notificationEndpoints/endpoint")).toBe(false);
    expect(subject.memory.has("notificationEndpoints/new")).toBe(true);
    expect(subject.memory.has("notificationEndpoints/other")).toBe(true);
    expect(subject.memory.document("notificationDeliveries/terminal")).toEqual({ householdId: "house", status: "delivered" });
  });

  it("[PUSH-013] 작은 purge page 재생·재시작은 같은 결과이며 다른 가구와 provider를 변경하지 않는다", async () => {
    const subject = setup();
    await subject.dispatcher.consume(event());
    subject.memory.seed("notificationEndpoints/other-house", { ...subject.endpoint, householdId: "other" });
    const actor = { systemRef: "access-purge", capabilities: ["householdLifecycle:purge" as const] };
    const application = createFirebaseNotificationHouseholdPurgeApplication(subject.database, 1);
    let checkpoint = "START";
    for (let page = 0; page < 20; page += 1) {
      const command = { householdId: "house", processId: "purge", checkpoint };
      const result = await application.purgeHouseholdData(actor, command);
      expect(await createFirebaseNotificationHouseholdPurgeApplication(subject.database, 1).purgeHouseholdData(actor, command)).toEqual(result);
      if (result.kind === "PurgeCompleted") break;
      if (result.kind !== "PageProcessed") throw new Error("PURGE_NOT_AUTHORIZED");
      checkpoint = result.nextCheckpoint;
    }
    expect(subject.memory.paths().filter((path) => !path.includes("notificationPurgeReceipts") && /notification(?:Endpoints|Inboxes|Intents|Deliveries)\//.test(path))).toEqual(["notificationEndpoints/other-house"]);
    expect(subject.send).toHaveBeenCalledTimes(1);
  });
});
