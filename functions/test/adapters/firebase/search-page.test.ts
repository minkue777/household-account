import { randomBytes } from "node:crypto";
import { FieldPath, type Firestore } from "firebase-admin/firestore";
import { describe, expect, it, vi } from "vitest";
import { FirebaseHouseholdCommandMembershipAdapter } from "../../../src/adapters/firebase/commands/firebaseHouseholdCommandInfrastructure";
import { privacyFirestore } from "../../../src/adapters/firebase/privacy/householdPrivacy";
import { createHouseholdQueryRouter } from "../../../src/bootstrap/queries/householdQueryRouter";
import { searchPageQuery } from "../../../src/bootstrap/queries/searchPageQuery";
import { InMemoryFirestore } from "../../support/in-memory-firestore";

const householdId = "home";
const home = "households/" + householdId;
const ledger = home + "/ledgerTransactions/";
const member = { householdId, memberId: "member", lifecycleState: "active", principalUid: "user" };
const metadata = { householdId, lifecycleState: "active", encryptionVersion: 1, encryptedHouseholdKey: "wrapped" };
const expense = { householdId, accountingDate: "2026-12-01", transactionType: "expense", amountInWon: 300 };
const request = {
  contractVersion: "household-query.v1", queryId: "search", householdId, query: "ledger.get-search-page.v1",
  payload: { transactionType: "expense" },
};
const range = { startDate: "2026-12-01", endDate: "2026-12-31", transactionType: "expense" };
const rangeRequest = { ...request, query: "ledger.get-range-page.v1", payload: range };

function setup() {
  // 메모리 Firestore는 문서 ID를 예약 필드 이름으로 비교합니다.
  vi.spyOn(FieldPath, "documentId").mockReturnValue("__name__" as unknown as FieldPath);
  const raw = new InMemoryFirestore();
  const key = randomBytes(32);
  const unwrap = vi.fn(async () => key);
  const db = privacyFirestore(raw as unknown as Firestore, { wrap: async () => "wrapped", unwrap });
  const memberships = new FirebaseHouseholdCommandMembershipAdapter(db);
  const router = createHouseholdQueryRouter({ handlers: new Map([
    [request.query, searchPageQuery(db)], [rangeRequest.query, searchPageQuery(db, "range")],
  ]), memberships });
  raw.seed(home, metadata);
  raw.seed(memberships.claimReference("user").path, member);
  raw.seed(home + "/memberships/user", member);
  const read = (payload: Record<string, unknown> = request.payload) =>
    router.execute({ principalUid: "user", request: { ...request, payload } });
  const readRange = (payload: Record<string, unknown> = range) =>
    router.execute({ principalUid: "user", request: { ...rangeRequest, payload } });
  return { db, raw, router, read, readRange, unwrap };
}

describe("보호 가구의 기간별 거래 조회", () => {
  it("통계 지출에는 구형 거래를 남기고 연간 지출 구독에는 수입까지 대조할 수 있는 값을 제공한다", async () => {
    const { db, raw, readRange } = setup();
    const legacy = { householdId, accountingDate: range.startDate, amount: 100 };
    const income = { ...expense, accountingDate: range.endDate, transactionType: "income" };
    await db.doc(ledger + "legacy").set({ ...legacy, rawText: "제외" });
    await db.doc(ledger + "income").set(income);
    // 기간 밖의 문서는 복호화하지 않습니다.
    raw.seed(ledger + "before", { ...expense, accountingDate: "2026-11-30" });
    raw.seed(ledger + "after", { ...expense, accountingDate: "2027-01-01" });
    const digest = expect.stringMatching(/^[a-f0-9]{64}$/);
    for (const [transactionType, transactions, scanned] of [
      ["expense", [{ id: "legacy", data: legacy, digest }], 2],
      ["income", [{ id: "income", data: income, digest }], 1],
      ["all", [{ id: "legacy", data: legacy, digest }, { id: "income", data: income, digest }], 2],
    ] as const) {
      await expect(readRange({ ...range, transactionType })).resolves.toEqual({
        kind: "success", queryId: request.queryId,
        data: { kind: "ready", transactions, nextAfterId: null, nextAfterDate: null, scanned },
      });
    }
  });

  it("빈 페이지 뒤에 같은 날짜의 나머지 거래와 다음 날짜의 작은 ID도 순서대로 읽는다", async () => {
    const { raw, db, readRange } = setup();
    for (let i = 0; i < 5_000; i++) {
      raw.seed(ledger + "d" + String(i).padStart(4, "0"), { ...expense, lifecycleState: "deleted" });
    }
    await db.doc(ledger + "z").set(expense);
    await db.doc(ledger + "a").set({ ...expense, accountingDate: "2026-12-02" });
    const cursor = { afterId: "d4999", afterDate: range.startDate };
    await expect(readRange()).resolves.toMatchObject({
      kind: "success", data: { transactions: [], nextAfterId: cursor.afterId, nextAfterDate: cursor.afterDate, scanned: 5_000 },
    });
    await expect(readRange({ ...range, ...cursor })).resolves.toMatchObject({
      kind: "success", data: { transactions: [{ id: "z" }, { id: "a" }], nextAfterId: null, nextAfterDate: null, scanned: 2 },
    });
  });

  it("잘못된 기간·커서와 대리 조회를 거부하고 다음 페이지에서도 회원 자격을 다시 확인한다", async () => {
    const { router, raw, readRange, unwrap } = setup();
    for (const patch of [{ startDate: "2026-00-01" }, { endDate: "2026-11-30" }, { afterId: "a" },
      { afterDate: range.startDate }, { afterDate: "2026-11-30", afterId: "a" }, { transactionType: "unknown" }, { path: "a" }]) {
      await expect(readRange({ ...range, ...patch })).resolves.toMatchObject({ kind: "error", code: "INVALID_PAYLOAD" });
    }
    await expect(router.execute({ principalUid: "admin", request: rangeRequest, administrator: {
      principalRef: "admin", capabilities: ["admin.household-data.read"],
    } })).resolves.toMatchObject({ kind: "error", code: "FORBIDDEN" });
    expect(unwrap).not.toHaveBeenCalled();
    await expect(readRange()).resolves.toMatchObject({ kind: "success", data: { transactions: [], scanned: 0 } });
    raw.seed(home + "/memberships/user", { ...member, lifecycleState: "removed" });
    await expect(readRange({ ...range, afterId: "a", afterDate: range.startDate }))
      .resolves.toMatchObject({ kind: "error", code: "HOUSEHOLD_FORBIDDEN" });
  });
});

describe("보호 가구의 전 기간 거래 검색", () => {
  it("평문 가구는 키나 원장을 읽지 않고 기존 검색으로 넘기며 보호 가구의 빈 원장은 정상 종료한다", async () => {
    const { raw, read, unwrap } = setup();
    raw.seed(home, { householdId, lifecycleState: "active" });
    const collections = vi.spyOn(raw, "documentsInCollection");
    await expect(read()).resolves.toMatchObject({ kind: "success", data: { kind: "fallback" } });
    expect(collections).not.toHaveBeenCalled();
    expect(unwrap).not.toHaveBeenCalled();
    raw.seed(home, metadata);
    await expect(read()).resolves.toMatchObject({ kind: "success", data: { kind: "ready", transactions: [], nextAfterId: null } });
  });

  it("수입과 지출을 구분하고 유형 없는 구형 지출과 분리·병합 거래의 표시 필드만 반환한다", async () => {
    const { db, raw, read } = setup();
    const legacy = { householdId, accountingDate: "2019-02-01", time: "08:00", amount: 100, cardLastFour: "1234" };
    const current = {
      ...expense, merchant: "가게", localTime: "10:01", categoryId: "food", aggregateVersion: 3,
      cardType: "captured", cardDisplay: "삼성(1234)", cardEvidence: "1234", source: "capture", memo: "메모", tags: ["태그"],
      splitGroup: { groupId: "group", index: 1, total: 3, originalId: "original" },
      mergeLeafIds: ["leaf"], mergedFrom: [{ merchant: "가게", amount: 300, category: "food", tags: ["태그"] }],
    };
    const income = { ...expense, transactionType: "income", merchant: "급여" };
    await db.doc(ledger + "b").set({
      ...current, rawText: "제외", captureId: "제외", splitGroup: { ...current.splitGroup, internal: "제외" },
      mergedFrom: [{ ...current.mergedFrom[0], rawText: "제외" }],
    });
    await db.doc(ledger + "a").set(legacy);
    await db.doc(ledger + "c").set(income);
    raw.seed(ledger + "foreign", { ...expense, householdId: "other" });
    for (const [id, patch] of Object.entries({
      deleted: { lifecycleState: "deleted" }, superseded: { lifecycleState: "superseded" },
      removed: { deletedAt: 123 }, invalid: { accountingDate: "0000-12-31" },
    })) await db.doc(ledger + id).set({ ...expense, ...patch });
    await expect(read()).resolves.toEqual({
      kind: "success", queryId: request.queryId,
      data: { kind: "ready", nextAfterId: null, transactions: [{ id: "a", data: legacy }, { id: "b", data: current }] },
    });
    await expect(read({ transactionType: "income" })).resolves.toEqual({
      kind: "success", queryId: request.queryId,
      data: { kind: "ready", nextAfterId: null, transactions: [{ id: "c", data: income }] },
    });
  });

  it("첫 5,000개가 모두 제외돼도 마지막 원본 문서 다음부터 이어 읽는다", async () => {
    const { raw, db, read } = setup();
    await db.doc(ledger + "last").set(expense);
    for (let i = 0; i < 5_000; i++) {
      raw.seed(ledger + "d" + String(i).padStart(4, "0"), { householdId, accountingDate: "2025-01-01", lifecycleState: "deleted" });
    }
    await expect(read()).resolves.toMatchObject({
      kind: "success", data: { kind: "ready", transactions: [], nextAfterId: "d4999" },
    });
    await expect(read({ transactionType: "expense", afterId: "d4999" })).resolves.toMatchObject({
      kind: "success", data: { kind: "ready", transactions: [{ id: "last", data: expense }], nextAfterId: null },
    });
    await expect(read({ transactionType: "income" })).resolves.toMatchObject({
      kind: "success", data: { kind: "ready", transactions: [], nextAfterId: null },
    });
  });

  it("한글 메모로 8MB를 넘는 응답은 온전한 문서 단위로 끊고 다음 페이지에 누락이나 중복이 없다", async () => {
    const { db, read } = setup();
    const memo = "가".repeat(180_000);
    const ids = Array.from({ length: 15 }, (_, i) => String(100 + i));
    for (const id of ids) await db.doc(ledger + id).set({ ...expense, memo });
    const first = await read();
    expect(first).toMatchObject({
      kind: "success", data: { kind: "ready", nextAfterId: "113", transactions: ids.slice(0, 14).map(id => ({ id })) },
    });
    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(8_000_000);
    await expect(read({ transactionType: "expense", afterId: "113" })).resolves.toMatchObject({
      kind: "success", data: { kind: "ready", nextAfterId: null, transactions: [{ id: "114", data: { memo } }] },
    });
  });

  it("유형 누락·임의 경로·잘못된 커서와 추가 인수를 키 조회 전에 거부한다", async () => {
    const { read, unwrap } = setup();
    for (const payload of [{}, { transactionType: "all" }, { ...request.payload, path: "other" },
      ...["", "  ", "a/b", ".", "..", "가".repeat(501), 3, null].map(afterId => ({ ...request.payload, afterId }))]) {
      await expect(read(payload)).resolves.toMatchObject({ kind: "error", code: "INVALID_PAYLOAD" });
    }
    expect(unwrap).not.toHaveBeenCalled();
  });

  it("관리자 대리·다른 가구를 차단하고 다음 페이지에서도 가구와 회원 자격을 다시 확인한다", async () => {
    const { raw, router, read } = setup();
    await expect(router.execute({ principalUid: "admin", request, administrator: {
      principalRef: "admin", capabilities: ["admin.household-data.read"],
    } })).resolves.toMatchObject({ kind: "error", code: "FORBIDDEN" });
    await expect(router.execute({ principalUid: "user", request: { ...request, householdId: "other" } }))
      .resolves.toMatchObject({ kind: "error", code: "FORBIDDEN" });
    await expect(read()).resolves.toMatchObject({ kind: "success" });
    const next = { ...request.payload, afterId: "a" };
    raw.seed(home + "/memberships/user", { ...member, lifecycleState: "removed" });
    await expect(read(next)).resolves.toMatchObject({ kind: "error", code: "HOUSEHOLD_FORBIDDEN" });
    raw.seed(home + "/memberships/user", member);
    raw.seed(home, { ...metadata, deletedAt: 1 });
    await expect(read(next)).resolves.toMatchObject({ kind: "error", code: "HOUSEHOLD_FORBIDDEN" });
  });

  it("불완전한 키·문서 간 암호문 바꿔치기·평문 혼재는 부분 결과나 대체 조회로 바꾸지 않는다", async () => {
    const { raw, db, read, unwrap } = setup();
    const unavailable = { kind: "error", queryId: request.queryId, code: "PRIVATE_DATA_UNAVAILABLE", retryable: true };
    unwrap.mockResolvedValueOnce(Buffer.alloc(31));
    await expect(read()).resolves.toEqual(unavailable);
    await db.doc(ledger + "a").set(expense);
    await db.doc(ledger + "b").set(expense);
    const stored = raw.document(ledger + "b")!;
    for (const record of [expense, raw.document(ledger + "a")!, { ...stored, merchant: "평문" }]) {
      raw.seed(ledger + "b", record);
      await expect(read()).resolves.toEqual(unavailable);
    }
    raw.seed(ledger + "b", stored);
    vi.spyOn(raw, "documentsInCollection").mockImplementationOnce(() => { throw new Error("OFFLINE"); });
    await expect(read({ ...request.payload, afterId: "a" })).resolves.toEqual(unavailable);
  });
});
