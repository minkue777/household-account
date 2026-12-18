import { createHash, randomBytes } from "node:crypto";
import type { Firestore } from "firebase-admin/firestore";
import { describe, expect, it, vi } from "vitest";
import { FirebaseHouseholdCommandMembershipAdapter } from "../../../src/adapters/firebase/commands/firebaseHouseholdCommandInfrastructure";
import { privacyFirestore } from "../../../src/adapters/firebase/privacy/householdPrivacy";
import { createFirebaseHouseholdQueryRegistry } from "../../../src/bootstrap/householdQueryRegistry";
import { createHouseholdQueryRouter } from "../../../src/bootstrap/queries/householdQueryRouter";
import { categoryCatalogDocument } from "../../support/category-catalog-document";
import { InMemoryFirestore } from "../../support/in-memory-firestore";

const householdId = "home";
const home = "households/home";
const month = "2026-12";
const member = { householdId, memberId: "member", lifecycleState: "active", principalUid: "user" };
const metadata = { householdId, lifecycleState: "active", encryptionVersion: 1, encryptedHouseholdKey: "wrapped" };
const transaction = { householdId, accountingDate: month + "-01", amountInWon: 300, merchant: "식당" };
const request = {
  contractVersion: "household-query.v1", queryId: "read", householdId, query: "ledger.get-home-month.v1", payload: { month },
};
const fallback = { kind: "success", queryId: request.queryId, data: { kind: "fallback" } };
const unavailable = { kind: "error", queryId: request.queryId, code: "PRIVATE_DATA_UNAVAILABLE", retryable: true };

function setup() {
  const raw = new InMemoryFirestore();
  const key = randomBytes(32);
  const unwrap = vi.fn(async () => key);
  const db = privacyFirestore(raw as unknown as Firestore, { wrap: async () => "wrapped", unwrap });
  const memberships = new FirebaseHouseholdCommandMembershipAdapter(db);
  const router = createHouseholdQueryRouter({ handlers: createFirebaseHouseholdQueryRegistry(db), memberships });
  const claim = memberships.claimReference(member.principalUid).path;
  raw.seed(home, metadata);
  raw.seed(claim, member);
  raw.seed(home + "/memberships/user", member);
  const read = (payload: Record<string, unknown> = { month }) =>
    router.execute({ principalUid: member.principalUid, request: { ...request, payload } });
  return { db, raw, router, read, claim, unwrap };
}

describe("보호 가구의 첫 화면 월 조회", () => {
  it("빈 월은 정상 결과이며 평문 가구는 키와 금융 자료를 조회하지 않는다", async () => {
    const { read, raw, unwrap } = setup();
    raw.seed(home, { householdId, lifecycleState: "active" });
    const collections = vi.spyOn(raw, "documentsInCollection");
    await expect(read()).resolves.toEqual(fallback);
    expect(unwrap).not.toHaveBeenCalled();
    expect(collections).not.toHaveBeenCalled();
    raw.seed(home, metadata);
    await expect(read()).resolves.toMatchObject({
      kind: "success", data: { kind: "ready", month, transactions: [], catalog: null, balances: [] },
    });
  });

  it("같은 월의 지출·수입, 구형 별칭, 표시용 중첩 필드와 전체 암호문의 해시만 반환한다", async () => {
    const { db, raw, read } = setup();
    const path = home + "/ledgerTransactions/a";
    const source = {
      ...transaction, date: month + "-01", transactionType: "expense", aggregateVersion: 3, categoryId: "food",
      localTime: "09:01", memo: "메모", cardType: "captured", cardDisplay: "카드", source: "capture",
      cardEvidence: "1234", localCurrencyType: "local", tags: ["여행"], derivedFromTransactionId: "parent",
      splitGroup: { originalId: "source", groupId: "g", index: 1, total: 3 }, mergeLeafIds: ["leaf"],
      mergedFrom: [{ amount: 10, merchant: "가게", category: "food", memo: "간식", tags: ["여행"] }],
    };
    const legacy = {
      householdId, accountingDate: month + "-31", amount: 500, category: "misc", time: "08:00", cardLastFour: "3456",
      transactionType: "income", splitGroupId: "group", splitIndex: 2, splitTotal: 3, splitOriginalId: "other",
    };
    await db.doc(path).set({
      ...source, rawText: "제외", captureId: "제외", splitGroup: { ...source.splitGroup, internal: "제외" },
      mergedFrom: [{ ...source.mergedFrom[0], rawText: "제외" }],
    });
    await db.doc(home + "/ledgerTransactions/b").set(legacy);
    for (const [id, patch] of Object.entries({
      old: { accountingDate: "2026-11-30" }, next: { accountingDate: "2027-01-01" }, removed: { deletedAt: 123 },
      deleted: { lifecycleState: "deleted" }, replaced: { lifecycleState: "superseded" },
    })) await db.doc(home + "/ledgerTransactions/" + id).set({ ...transaction, ...patch });
    const { categoryAliases, ...catalog } = categoryCatalogDocument(householdId, [{ categoryId: "food", budgetInWon: 0 }]);
    await db.doc(home + "/categoryCatalog/current").set({
      ...catalog, categoryAliases, categories: [{ ...catalog.categories[0], internal: "제외" }],
    });
    const currency = { localCurrencyType: "local", balance: 0, observedAt: "2026-12-01T10:00:00Z" };
    await db.doc(home + "/localCurrencyBalances/local").set({ ...currency, privateNote: "제외" });
    const fields = raw.document(path)!.privateFieldsV1 as Record<string, string>;
    const digest = createHash("sha256").update(JSON.stringify(
      Object.entries(fields).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
    )).digest("hex");
    await expect(read()).resolves.toEqual({
      kind: "success", queryId: request.queryId, data: {
        kind: "ready", month, catalog, balances: [],
        transactions: [{ id: "a", data: source, digest }, { id: "b", data: legacy, digest: expect.stringMatching(/^[0-9a-f]{64}$/) }],
      },
    });
  });

  it("잘못된 월과 조회 경로 추가를 거절한다", async () => {
    const { read, unwrap } = setup();
    for (const payload of [{}, { month: "2026-00" }, { month: "2026-13" }, { month: "2026-1" }, { month, path: "other" }]) {
      await expect(read(payload)).resolves.toMatchObject({ kind: "error", code: "INVALID_PAYLOAD" });
    }
    expect(unwrap).not.toHaveBeenCalled();
  });

  it("관리자 대리·다른 가구·계정 연결 해제와 키 재사용 중 회원·가구 변경을 차단한다", async () => {
    const { raw, router, read, claim, unwrap } = setup();
    await expect(router.execute({ principalUid: "admin", request, administrator: {
      principalRef: "admin", capabilities: ["admin.household-data.read"],
    } })).resolves.toMatchObject({ kind: "error", code: "FORBIDDEN" });
    await expect(router.execute({ principalUid: "user", request: { ...request, householdId: "other" } }))
      .resolves.toMatchObject({ kind: "error", code: "FORBIDDEN" });
    await expect(read()).resolves.toMatchObject({ kind: "success" });
    raw.seed(claim, { ...member, lifecycleState: "removed" });
    await expect(read()).resolves.toMatchObject({ kind: "error", code: "FORBIDDEN" });
    raw.seed(claim, member);
    for (const patch of [{ memberId: "other" }, { principalUid: "other" }, { lifecycleState: "removed" }]) {
      raw.seed(home + "/memberships/user", { ...member, ...patch });
      await expect(read()).resolves.toMatchObject({ kind: "error", code: "HOUSEHOLD_FORBIDDEN" });
    }
    raw.seed(home + "/memberships/user", member);
    raw.seed(home, { ...metadata, deletedAt: 1 });
    await expect(read()).resolves.toMatchObject({ kind: "error", code: "HOUSEHOLD_FORBIDDEN" });
    expect(unwrap).toHaveBeenCalledTimes(1);
  });

  it("불완전한 키·위조된 암호문·평문 혼재는 일부 성공이나 대체 조회로 바꾸지 않는다", async () => {
    const { raw, db, read, unwrap } = setup();
    unwrap.mockResolvedValueOnce(Buffer.alloc(31));
    await expect(read()).resolves.toEqual(unavailable);
    const path = home + "/ledgerTransactions/txn";
    await db.doc(path).set(transaction);
    const stored = raw.document(path)!;
    for (const record of [transaction, { ...stored, privateFieldsV1: { amountInWon: "broken" } },
      { ...stored, merchant: "혼재" }, { ...stored, memo: "평문" }]) {
      raw.seed(path, record);
      await expect(read()).resolves.toEqual(unavailable);
    }
    raw.seed(path, stored);
    raw.seed(home + "/categoryCatalog/current", { householdId, categories: [] });
    await expect(read()).resolves.toEqual(unavailable);
    raw.remove(home + "/categoryCatalog/current");
    raw.seed(home + "/localCurrencyBalances/local", { balanceInWon: 1 });
    await expect(read()).resolves.toMatchObject({ kind: "success", data: { balances: [], transactions: { length: 1 } } });
  });

  it("500건을 한 번에 읽고 501건부터는 첫 500건도 반환하지 않는다", async () => {
    const { db, read } = setup();
    const insert = (i: number) => db.doc(home + "/ledgerTransactions/" + i).set(transaction);
    await Promise.all(Array.from({ length: 500 }, (_, i) => insert(i)));
    const result = await read();
    expect(result).toMatchObject({ kind: "success", data: { kind: "ready", transactions: { length: 500 } } });
    await insert(500);
    await expect(read()).resolves.toEqual(fallback);
  });

  it("표시할 응답의 UTF-8 크기가 8MB를 넘으면 전체 대체 조회를 선택한다", async () => {
    const { db, read } = setup();
    const memo = "가".repeat(180_000);
    for (let i = 0; i < 15; i++) await db.doc(home + "/ledgerTransactions/" + i).set({ ...transaction, memo });
    await expect(read()).resolves.toEqual(fallback);
  });
});
