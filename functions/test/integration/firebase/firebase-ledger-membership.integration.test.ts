import { deleteApp, initializeApp, type App } from "firebase-admin/app";
import { getFirestore, type Firestore } from "firebase-admin/firestore";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { principalClaimId } from "../../../src/adapters/firebase/access/firebasePrincipalMembershipClaim";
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
  return { send, expectRecorded, claim, membership, ledger, remove: () => changeStatus("remove"), restore: () => changeStatus("restore") };
}

describe.runIf(process.env.FIRESTORE_EMULATOR_HOST)("[LED-008][HH-012] 원장 저장과 가구원 제거 순서", () => {
  let app: App;
  beforeAll(() => {
    app = initializeApp({ projectId: "demo-household-ledger-membership" }, "ledger-membership");
    database = getFirestore(app);
  });
  afterAll(async () => { await deleteApp(app); });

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
