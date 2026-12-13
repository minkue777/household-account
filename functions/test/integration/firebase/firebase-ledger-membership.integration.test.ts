import { deleteApp, initializeApp, type App } from "firebase-admin/app";
import { getFirestore, type Firestore } from "firebase-admin/firestore";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { principalClaimId } from "../../../src/adapters/firebase/access/firebasePrincipalMembershipClaim";
import { FirebaseCaptureMembershipResolver } from "../../../src/adapters/firebase/payment-capture/firebaseCaptureMembershipResolver";
import { FirebaseCaptureLedgerPersistence } from "../../../src/adapters/firebase/payment-capture/firebaseCaptureLedgerPersistence";
import {
  FirebaseHouseholdCommandMembershipAdapter,
  FirebaseHouseholdCommandReceiptAdapter,
  Sha256HouseholdCommandHashAdapter,
} from "../../../src/adapters/firebase/commands/firebaseHouseholdCommandInfrastructure";
import { createAdminAccessRouter } from "../../../src/bootstrap/admin/adminAccess";
import { createAdminMemberAccessHandlers } from "../../../src/bootstrap/admin/handlers/adminMemberAccessHandlers";
import { createHouseholdCommandRouter } from "../../../src/bootstrap/commands/householdCommandRouter";
import { createLedgerHouseholdCommandHandlers } from "../../../src/bootstrap/commands/ledgerHouseholdCommandHandlers";
import { verifiedSystemAdministrator } from "../../../src/bootstrap/verifiedSystemAdministrator";
import { categoryCatalogDocument } from "../../support/category-catalog-document";
import { paymentCommand } from "../../support/capture-submission-command";

const requestedAt = "2026-12-13T00:00:00.000Z";
const memberId = "member";
const record = "ledger.record-manual-transaction.v1";
const expense = { transactionType: "expense", merchant: "가게", amountInWon: 1000, categoryId: "food", accountingDate: "2026-12-13" };
let database: Firestore;
let sequence = 0;

async function fixture(options: { legacy?: boolean; capabilities?: unknown } = {}) {
  const householdId = `ledger-${Date.now()}-${++sequence}`;
  const principalUid = `uid-${householdId}`;
  const household = database.collection("households").doc(householdId);
  const claim = database.collection("principalMembershipClaims").doc(principalClaimId(principalUid));
  const membership = household.collection("memberships").doc(principalUid);
  const ledger = household.collection("ledgerTransactions");
  const binding = {
    principalUid, householdId, memberId, lifecycleState: "active", aggregateVersion: 3,
    ...(options.capabilities === undefined ? {} : { capabilities: options.capabilities }),
  };
  const batch = database.batch();
  batch.set(household, { lifecycleState: "active" });
  batch.set(household.collection("members").doc(memberId), {
    householdId, memberId, linkedPrincipalUid: principalUid, displayName: "가구원", lifecycleState: "active", aggregateVersion: 3,
  });
  batch.set(membership, { ...binding, status: "active" });
  if (!options.legacy) batch.set(claim, binding);
  batch.set(household.collection("assetOwnerProfiles").doc("profile"), {
    profileId: "profile", householdId, linkedMemberId: memberId, profileType: "member", lifecycleState: "active", aggregateVersion: 1,
  });
  batch.set(household.collection("categoryCatalog").doc("current"), categoryCatalogDocument(householdId, [{ categoryId: "food" }]));
  await batch.commit();

  const admin = createAdminAccessRouter({ handlers: new Map(createAdminMemberAccessHandlers(database)) });
  async function changeStatus(operation: "remove" | "restore") {
    const id = `${operation}-${householdId}`;
    const result = await admin.execute({
      principalUid: "admin", administrator: verifiedSystemAdministrator("admin", { systemAdmin: true }), requestedAt,
      request: {
        contractVersion: "admin-access.v1", requestId: id, idempotencyKey: id, operation: `${operation}-household-member`,
        payload: { householdId, memberId, ...(operation === "remove" ? { reason: "테스트", expectedVersion: 3 } : { expectedVersion: 4 }) },
      },
    });
    expect(result).toMatchObject({ kind: "success", data: { membershipStatus: operation === "remove" ? "removed" : "active" } });
  }

  const memberships = new FirebaseHouseholdCommandMembershipAdapter(database);
  function send({
    command = record, commandId = "post", idempotencyKey = commandId, payload = expense, afterCheck,
  }: {
    command?: string; commandId?: string; idempotencyKey?: string; payload?: Record<string, unknown>;
    afterCheck?: () => Promise<unknown>;
  } = {}) {
    const router = createHouseholdCommandRouter({
      handlers: createLedgerHouseholdCommandHandlers(database),
      receipts: new FirebaseHouseholdCommandReceiptAdapter(database),
      hashes: new Sha256HouseholdCommandHashAdapter(),
      memberships: { async resolveActor(input) {
        const result = await memberships.resolveActor(input);
        if (afterCheck) {
          expect(result.kind).toBe("active");
          await afterCheck();
        }
        return result;
      } },
    });
    return router.execute({ principalUid, requestedAt, request: {
      contractVersion: "household-command.v1", command, commandId, idempotencyKey, householdId, payload,
    } });
  }
  async function expectRecorded(count: number) {
    const [transactions, receipts, events] = await Promise.all([
      ledger.get(),
      database.collection("commandReceipts").doc("household-finance-ledger").collection("receipts").where("householdId", "==", householdId).get(),
      database.collection("outboxEvents").where("householdId", "==", householdId).get(),
    ]);
    expect(transactions.size).toBe(count);
    expect(receipts.size).toBe(count);
    expect(events.docs.filter(doc => doc.data().eventType.startsWith("Transaction"))).toHaveLength(count);
  }
  return { send, expectRecorded, claim, membership, ledger, household, principalUid, remove: () => changeStatus("remove"), restore: () => changeStatus("restore") };
}

async function captureFixture(legacy = false) {
  const subject = await fixture({ legacy });
  const { household, principalUid } = subject;
  const householdId = household.id;
  const batch = database.batch();
  batch.set(database.collection("users").doc(principalUid).collection("householdMembershipViews").doc(householdId), {
    householdId, memberId, lifecycleState: "active",
  });
  batch.set(household.collection("registeredCards").doc("toss"), {
    ownerMemberId: memberId, companyLabel: "토스", lifecycleState: "active",
  });
  batch.set(household.collection("registeredCards").doc("kb"), {
    ownerMemberId: memberId, companyLabel: "국민", lastFour: "1234", lifecycleState: "active",
  });
  batch.set(household.collection("categoryCatalog").doc("current"),
    categoryCatalogDocument(householdId, [{ categoryId: "food" }], { defaultCategoryId: "food" }));
  await batch.commit();

  // 에뮬레이터 전용 앱을 초기화한 뒤 배포용 callable과 같은 구성을 사용합니다.
  const { submitAndroidRawNotification, submitCaptureEnvelope } = await import("../../../src/bootstrap/firebaseCaptureSubmission");
  const context = { auth: { uid: principalUid, token: {
    hcaClient: "native", hcaCaptureHouseholdId: householdId, hcaCaptureMemberId: memberId,
  } } } as Parameters<typeof submitAndroidRawNotification.run>[1];
  function raw(cancel = false) {
    return submitAndroidRawNotification.run({
      contractVersion: "android-raw-notification.v1",
      observationId: cancel ? "observation.cancel" : "observation.approval",
      packageName: "viva.republica.toss",
      notification: {
        postedAt: cancel ? "2026-12-13T10:00:00+09:00" : "2026-12-12T10:00:00+09:00",
        title: "토스", textLines: ["토스뱅크 체크카드 | 합성 가게", cancel ? "10,000원 결제 취소" : "10,000원 결제", "500원 캐시백"],
      },
    }, context);
  }
  function typed() {
    const { envelope } = paymentCommand({ rootIdempotencyKey: "typed", originChannel: "android-notification" });
    return submitCaptureEnvelope.run({ ...envelope, parser: { parserId: "kb-card-parser", parserVersion: "2.0.0" } }, context);
  }
  async function afterCheck(send: () => Promise<unknown>, change = subject.remove) {
    const resolve = FirebaseCaptureMembershipResolver.prototype.resolve;
    const spy = vi.spyOn(FirebaseCaptureMembershipResolver.prototype, "resolve").mockImplementationOnce(async function (
      this: FirebaseCaptureMembershipResolver, ...args
    ) {
      const result = await resolve.apply(this, args);
      expect(result.kind).toBe("active");
      await change();
      return result;
    });
    try {
      return await send();
    } finally {
      spy.mockRestore();
    }
  }
  async function expectCapture(state: "none" | "active" | "cancelled") {
    const [transactions, dedup, receipts, events, roots] = await Promise.all([
      subject.ledger.get(), household.collection("ledgerDedupKeys").get(),
      database.collection("commandReceipts").doc("payment-capture-ledger").collection("receipts").where("householdId", "==", householdId).get(),
      database.collection("outboxEvents").where("householdId", "==", householdId).get(),
      household.collection("captureSubmissionReceipts").get(),
    ]);
    const count = state === "none" ? 0 : state === "active" ? 1 : 2;
    expect(transactions.size).toBe(state === "active" ? 1 : 0);
    expect(dedup.docs.map(doc => doc.data().state)).toEqual(state === "none" ? [] : [state]);
    expect(receipts.size).toBe(count);
    expect(events.docs.filter(doc => doc.data().eventType.startsWith("Transaction"))).toHaveLength(count);
    expect(roots.docs.filter(doc => doc.data().state === "completed")).toHaveLength(state === "cancelled" ? 1 : 0);
  }
  return { ...subject, raw, typed, afterCheck, expectCapture };
}

describe.runIf(process.env.FIRESTORE_EMULATOR_HOST)("[LED-008][HH-012] 원장 저장과 가구원 제거 순서", () => {
  let app: App;
  beforeAll(() => {
    app = initializeApp({ projectId: "demo-household-ledger-membership" }, "ledger-membership");
    database = getFirestore(app);
  });
  afterAll(async () => { await deleteApp(app); });

  describe("Android 자동 수집", () => {
    const denied = { code: "permission-denied" };
    it.each(["raw", "typed"] as const)("승인 직전 제거 시 성공과 원장 변경을 남기지 않는다 (%s)", async path => {
      const subject = await captureFixture();
      await expect(subject.afterCheck(subject[path])).rejects.toMatchObject(denied);
      await subject.expectCapture("none");
    });

    it.each(["raw", "typed"] as const)("동일 기기 재시도는 한 건만 남기고 제거된 요청에 이전 성공을 재생하지 않는다 (%s)", async path => {
      const subject = await captureFixture();
      const initial = await subject[path]();
      expect(initial.result.transactionResult?.kind).toBe("created");
      expect(await subject[path]()).toEqual(initial);
      await expect(subject.afterCheck(subject[path])).rejects.toMatchObject(denied);
      await subject.restore();
      await expect(subject[path]()).rejects.toMatchObject(denied);
      await subject.expectCapture("active");
    });

    it.each([false, true])("제거 직후 같은 멤버로 복구해도 진행 중인 승인을 거부한다 (legacy=%s)", async legacy => {
      const subject = await captureFixture(legacy);
      await expect(subject.afterCheck(subject.raw, async () => {
        if (legacy) {
          // 전역 claim 전환 전 소속 문서는 같은 ID로 다시 생겨도 구별합니다.
          const binding = await subject.membership.get();
          await subject.membership.delete();
          await subject.membership.create(binding.data()!);
        } else {
          await subject.remove();
          await subject.restore();
        }
      })).rejects.toMatchObject(denied);
      await subject.expectCapture("none");
      expect((await subject.raw()).result.transactionResult?.kind).toBe("created");
    });

    it("소속 확인 직후 제거되면 취소를 시작하거나 승인 거래를 삭제하지 않는다", async () => {
      const subject = await captureFixture();
      await subject.raw();
      await expect(subject.afterCheck(() => subject.raw(true))).rejects.toMatchObject(denied);
      expect((await subject.household.collection("captureSubmissionReceipts").get()).empty).toBe(true);
      await subject.expectCapture("active");
    });

    it("취소 시작 후 원장 반영 직전에 제거되면 기존 승인과 중복 방지 기록을 보존한다", async () => {
      const subject = await captureFixture();
      await subject.raw();
      const cancel = FirebaseCaptureLedgerPersistence.prototype.cancel;
      const spy = vi.spyOn(FirebaseCaptureLedgerPersistence.prototype, "cancel").mockImplementationOnce(async function (
        this: FirebaseCaptureLedgerPersistence, command
      ) {
        await subject.remove();
        return cancel.call(this, command);
      });
      try {
        await expect(subject.raw(true)).rejects.toMatchObject(denied);
        expect(spy).toHaveBeenCalledOnce();
      } finally {
        spy.mockRestore();
      }
      await subject.expectCapture("active");
    });

    it("취소 재시도 후에도 삭제는 한 번만 일어나며 제거된 요청에 완료 결과를 재생하지 않는다", async () => {
      const subject = await captureFixture();
      await subject.raw();
      const cancelled = await subject.raw(true);
      expect(cancelled.result.transactionResult?.kind).toBe("cancelled");
      expect(await subject.raw(true)).toEqual(cancelled);
      await expect(subject.afterCheck(() => subject.raw(true))).rejects.toMatchObject(denied);
      await subject.restore();
      await expect(subject.raw(true)).rejects.toMatchObject(denied);
      await subject.expectCapture("cancelled");
    });
  });

  it("자격 확인 직후 제거되면 거래·완료 기록·이벤트를 모두 거부한다", async () => {
    const subject = await fixture();
    expect(await subject.send({ afterCheck: subject.remove })).toMatchObject({ kind: "error", retryable: false });
    expect(await subject.send()).toMatchObject({ kind: "error", code: "HOUSEHOLD_FORBIDDEN" });
    await subject.expectRecorded(0);
  });

  it.each(["post", "router-key"])("지출이 먼저 확정되면 한 건만 남고 제거·복구 전의 결과를 재사용하지 않는다 (%s)", async idempotencyKey => {
    const subject = await fixture();
    expect(await subject.send({ idempotencyKey })).toMatchObject({ kind: "success" });
    expect(await subject.send({ idempotencyKey })).toMatchObject({ kind: "success" });
    expect(await subject.send({ idempotencyKey, afterCheck: subject.remove })).toMatchObject({ kind: "error", retryable: false });
    await subject.restore();
    expect(await subject.send({ idempotencyKey })).toMatchObject({ kind: "error", retryable: false });
    await subject.expectRecorded(1);
    expect(await subject.send({ commandId: "new-post" })).toMatchObject({ kind: "success" });
    await subject.expectRecorded(2);
  });

  it("같은 UID·멤버를 복구해도 제거 전에 승인된 요청은 저장하지 않는다", async () => {
    const subject = await fixture();
    const result = await subject.send({ afterCheck: async () => { await subject.remove(); await subject.restore(); } });
    expect(result).toMatchObject({ kind: "error", retryable: false });
    await subject.expectRecorded(0);
  });

  it.each(["update", "delete"])("%s 직전 제거되면 기존 지출을 유지한다", async operation => {
    const subject = await fixture();
    expect(await subject.send()).toMatchObject({ kind: "success" });
    const original = (await subject.ledger.get()).docs[0];
    const result = await subject.send({
      command: `ledger.${operation}-transaction.v1`, commandId: operation, afterCheck: subject.remove,
      payload: { transactionId: original.id, expectedVersion: 1, ...(operation === "update" ? { patch: { memo: "수정" } } : {}) },
    });
    expect(result).toMatchObject({ kind: "error", retryable: false });
    expect((await original.ref.get()).data()).toEqual(original.data());
    await subject.expectRecorded(1);
  });

  it.each([false, true])("구형 필드 누락은 허용하고 명시적 읽기 전용·빈 권한은 거부한다 (legacy=%s)", async legacy => {
    const normal = await fixture({ legacy });
    expect(await normal.send()).toMatchObject({ kind: "success" });
    await normal.expectRecorded(1);
    for (const capabilities of [["household.read"], [], null]) {
      const restricted = await fixture({ legacy, capabilities });
      expect(await restricted.send()).toMatchObject({ kind: "error", code: "HOUSEHOLD_FORBIDDEN" });
      await restricted.expectRecorded(0);
    }
  });

  it.each([false, true])("진행 중 권한 축소는 기존 권한을 무효화한다 (legacy=%s)", async legacy => {
    const subject = await fixture({ legacy });
    const result = await subject.send({ afterCheck: () => (legacy ? subject.membership : subject.claim).update({ capabilities: [] }) });
    expect(result).toMatchObject({ kind: "error", retryable: false });
    await subject.expectRecorded(0);
  });

  it("명시적인 빈 권한은 관리자 제거·복구 후에도 확대하지 않는다", async () => {
    const subject = await fixture({ capabilities: [] });
    await subject.remove();
    await subject.restore();
    expect((await subject.claim.get()).data()?.capabilities).toEqual([]);
    expect(await subject.send()).toMatchObject({ kind: "error", code: "HOUSEHOLD_FORBIDDEN" });
    await subject.expectRecorded(0);
  });

  it.each([{ principalUid: "other" }, { memberId: "other" }, { householdId: "other" }, { status: "removed" }])(
    "전역 claim이 없어도 저장 직전의 소속 변경을 거절한다 %j", async change => {
      const subject = await fixture({ legacy: true });
      expect(await subject.send({ afterCheck: () => subject.membership.update(change) })).toMatchObject({ kind: "error", retryable: false });
      await subject.expectRecorded(0);
    },
  );
});
