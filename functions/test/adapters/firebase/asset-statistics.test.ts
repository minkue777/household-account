import { randomBytes } from "node:crypto";
import { FieldPath, type Firestore } from "firebase-admin/firestore";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FirebaseHouseholdCommandMembershipAdapter } from "../../../src/adapters/firebase/commands/firebaseHouseholdCommandInfrastructure";
import { privacyFirestore } from "../../../src/adapters/firebase/privacy/householdPrivacy";
import { assetStatisticsQuery } from "../../../src/bootstrap/queries/assetStatisticsQuery";
import { createHouseholdQueryRouter } from "../../../src/bootstrap/queries/householdQueryRouter";
import { InMemoryFirestore } from "../../support/in-memory-firestore";

const householdId = "home";
const home = "households/home";
const history = home + "/assetSnapshots/";
const member = { householdId, memberId: "member", lifecycleState: "active", principalUid: "user" };
const request = { contractVersion: "household-query.v1", queryId: "statistics", householdId };
const daily = {
  localDate: "2026-12-01", total: 300, financial: 230, byType: { stock: 230 },
  byOwnerRefKey: { archived: 300 }, ownerDisplayNames: { archived: "이전 소유자" },
};
const historyQuery = "reporting.get-asset-history.v1";
const yearQuery = "reporting.get-dividend-year.v1";
const endDate = "2026-12-02";

function setup() {
  vi.spyOn(FieldPath, "documentId").mockReturnValue("__name__" as unknown as FieldPath);
  const raw = new InMemoryFirestore();
  const key = randomBytes(32);
  const unwrap = vi.fn(async () => key);
  const db = privacyFirestore(raw as unknown as Firestore, { wrap: async () => "wrapped", unwrap });
  const memberships = new FirebaseHouseholdCommandMembershipAdapter(db);
  const router = createHouseholdQueryRouter({ handlers: new Map([
    [historyQuery, assetStatisticsQuery(db, "history")],
    [yearQuery, assetStatisticsQuery(db, "dividends")],
  ]), memberships });
  raw.seed(home, { householdId, lifecycleState: "active", encryptionVersion: 1, encryptedHouseholdKey: "wrapped" });
  raw.seed(memberships.claimReference("user").path, member);
  raw.seed(home + "/memberships/user", member);
  const read = (query: string, payload: Record<string, unknown>) =>
    router.execute({ principalUid: "user", request: { ...request, query, payload } });
  return { db, raw, router, read, unwrap };
}

afterEach(() => vi.restoreAllMocks());

describe("보호 가구의 자산 통계", () => {
  it("이전 소유자·동일 날짜의 스냅샷을 순서대로 읽고 종료일 이후와 내부 이력은 제외한다", async () => {
    const { db, raw, read } = setup();
    await db.doc(history + "b").set({ ...daily, sourceAssetVersions: { hidden: 2 } });
    await db.doc(history + "c").set({ ...daily, localDate: endDate });
    await db.doc(history + "a").set(daily);
    raw.seed(history + "future", { ...daily, localDate: "2026-12-03" });
    await expect(read(historyQuery, { endDate, afterDate: daily.localDate, afterId: "a" })).resolves.toEqual({
      kind: "success", queryId: request.queryId, data: {
        kind: "ready", householdId, nextAfterDate: null, nextAfterId: null,
        rows: [{ id: "b", data: daily }, { id: "c", data: { ...daily, localDate: endDate } }],
      },
    });
  });

  it("8MB를 넘으면 날짜와 문서 ID로 마지막 행 다음부터 이어 읽는다", async () => {
    const { db, read } = setup();
    const ownerDisplayNames = { archived: "가".repeat(180_000) };
    const ids = Array.from({ length: 15 }, (_, i) => String(100 + i));
    for (const id of ids) await db.doc(history + id).set({ ...daily, ownerDisplayNames });
    const result = await read(historyQuery, { endDate });
    expect(result).toMatchObject({ kind: "success", data: {
      nextAfterDate: daily.localDate, nextAfterId: "113", rows: ids.slice(0, 14).map(id => ({ id })),
    } });
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(8_000_000);
    await expect(read(historyQuery, { endDate, afterDate: daily.localDate, afterId: "113" })).resolves.toMatchObject({
      kind: "success", data: { nextAfterId: null, nextAfterDate: null, rows: [{ id: "114" }] },
    });
  });

  it("선택 연도만 복호화하고 지급 연도가 없는 구형 내역, 확정 전 공시와 빈 연도를 보존한다", async () => {
    const { db, raw, read } = setup();
    const paid = { householdId, paymentDate: "2026-05-01", totalAmount: 0, eligibleQuantity: 0, status: "paid" };
    const annual = { monthlyData: [20], events: { paid: { quantity: 0, totalAmount: 0 } } };
    await db.doc("dividend_snapshots/home_2026").set({ householdId, ...annual, monthlyAmounts: [20], sourceCheckpoint: "hidden" });
    await db.doc("dividend_events/old").set({ ...paid, sourceAssetIds: ["hidden"] });
    const announcement = { householdId, paymentYear: 2026, status: "announced", instrumentCode: "ETF" };
    raw.seed("dividend_events/upcoming", announcement);
    raw.seed("dividend_events/other", { ...paid, householdId: "other" });
    raw.seed("dividend_events/past", { ...paid, paymentYear: 2025 });
    raw.seed("dividend_snapshots/home_2025", { householdId, privateFieldsV1: { events: "bad" } });
    await expect(read(yearQuery, { year: 2026 })).resolves.toEqual({
      kind: "success", queryId: request.queryId, data: {
        kind: "ready", householdId, year: 2026, snapshot: annual, nextAfterId: null,
        events: [{ id: "old", data: paid }, { id: "upcoming", data: announcement }],
      },
    });
    await expect(read(yearQuery, { year: 2027 })).resolves.toMatchObject({
      kind: "success", data: { snapshot: null, events: [], nextAfterId: null },
    });
  });

  it("첫 5,000건이 모두 다른 연도여도 이어 읽고 연간 합계는 처음에만 제공한다", async () => {
    const { db, raw, read } = setup();
    for (let i = 0; i < 5000; i++) raw.seed("dividend_events/a" + (10000 + i), { householdId, paymentYear: 2025 });
    await db.doc("dividend_events/last").set({ householdId, paymentYear: 2026, eligibleQuantity: 2 });
    await db.doc("dividend_snapshots/home_2026").set({ householdId, monthlyData: [20] });
    await expect(read(yearQuery, { year: 2026 })).resolves.toMatchObject({
      kind: "success", data: { snapshot: { monthlyData: [20] }, events: [], nextAfterId: "a14999" },
    });
    await expect(read(yearQuery, { year: 2026, afterId: "a14999" })).resolves.toMatchObject({
      kind: "success", data: { snapshot: null, events: [{ id: "last" }], nextAfterId: null },
    });
  });

  it("잘못된 기간과 경로, 관리자와 다른 가구를 차단하고 다음 요청에서 자격을 다시 확인한다", async () => {
    const { raw, read, router, unwrap } = setup();
    for (const payload of [{}, { endDate, afterId: "a" }, { endDate, afterDate: "2026-12-03", afterId: "a" },
      { endDate, afterDate: endDate, afterId: "a/b" }, { endDate, path: "a" }]) {
      await expect(read(historyQuery, payload)).resolves.toMatchObject({ kind: "error", code: "INVALID_PAYLOAD" });
    }
    for (const payload of [{ year: "2026" }, { year: 2026.1 }, { year: 2026, afterId: ".." }]) {
      await expect(read(yearQuery, payload)).resolves.toMatchObject({ kind: "error", code: "INVALID_PAYLOAD" });
    }
    const envelope = { ...request, query: yearQuery, payload: { year: 2026 } };
    await expect(router.execute({ principalUid: "admin", request: envelope, administrator: {
      principalRef: "admin", capabilities: ["admin.household-data.read"],
    } })).resolves.toMatchObject({ kind: "error", code: "FORBIDDEN" });
    await expect(router.execute({ principalUid: "user", request: { ...envelope, householdId: "other" } }))
      .resolves.toMatchObject({ kind: "error", code: "FORBIDDEN" });
    expect(unwrap).not.toHaveBeenCalled();
    await expect(read(yearQuery, { year: 2026 })).resolves.toMatchObject({ kind: "success" });
    raw.seed(home + "/memberships/user", { ...member, lifecycleState: "removed" });
    await expect(read(yearQuery, { year: 2026, afterId: "a" })).resolves.toMatchObject({ kind: "error", code: "HOUSEHOLD_FORBIDDEN" });
  });

  it("평문 혼재·연간 합계의 다른 가구 소유 표시는 실패하고 비보호 가구만 일반 조회로 넘긴다", async () => {
    const { raw, read } = setup();
    const failure = { kind: "error", code: "PRIVATE_DATA_UNAVAILABLE" };
    raw.seed(history + "a", daily);
    raw.seed("dividend_events/legacy", { householdId, paymentDate: "2026-04-30", totalAmount: 1 });
    raw.seed("dividend_snapshots/home_2025", { householdId: "other", monthlyData: [10] });
    await expect(read(historyQuery, { endDate })).resolves.toMatchObject(failure);
    await expect(read(yearQuery, { year: 2026 })).resolves.toMatchObject(failure);
    await expect(read(yearQuery, { year: 2025 })).resolves.toMatchObject(failure);
    raw.seed(home, { householdId, lifecycleState: "active" });
    await expect(read(yearQuery, { year: 2026 })).resolves.toMatchObject({ kind: "success", data: { kind: "fallback" } });
  });
});
