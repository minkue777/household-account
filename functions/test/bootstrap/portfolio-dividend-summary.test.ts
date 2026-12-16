import { afterEach, expect, it, vi } from "vitest";
import type { Firestore } from "firebase-admin/firestore";
import { createFirebaseHouseholdQueryRegistry } from "../../src/bootstrap/householdQueryRegistry";
import { FirebasePortfolioDividendProjectionReader } from "../../src/adapters/firebase/portfolio/firebasePortfolioDividendProjectionReader";
import { NaverDividendYieldReader } from "../../src/adapters/http/naverDividendYieldReader";
import { createHouseholdQueryRouter } from "../../src/bootstrap/queries/householdQueryRouter";
import { FirebaseExternalQueryQuota } from "../../src/adapters/firebase/operations/firebaseExternalQueryQuota";
import { InMemoryFirestore } from "../support/in-memory-firestore";

afterEach(() => { vi.restoreAllMocks(); });

it("[MARKET-001] 관리자 일괄 조회는 종목별 한도를 원자적으로 차감하고 일부 배당률 오류 시 저장 내역을 보존한다", async () => {
  const db = new InMemoryFirestore() as unknown as Firestore;
  const read = vi.spyOn(FirebasePortfolioDividendProjectionReader.prototype, "readMany").mockImplementation(async ({ instrumentCodes }) =>
    instrumentCodes.map(code => ({ code, name: code, recentDividend: 88, paymentDate: "2026-10-02",
      frequency: 1, dividendYield: null, annualDividendPerShare: 88, isEstimated: false as const, paymentEvents: [] })));
  const yields = vi.spyOn(NaverDividendYieldReader.prototype, "read").mockImplementation(async code => {
    if (code === "069500") throw new Error("TIMEOUT");
    return 0;
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const router = createHouseholdQueryRouter({
    handlers: createFirebaseHouseholdQueryRegistry(db),
    memberships: { resolveActor: async () => ({ kind: "forbidden" as const }) },
    externalQueryQuota: new FirebaseExternalQueryQuota(db, () => 0, { principal: 2, ip: 3, windowMs: 60000 }),
  });
  const query = (uid: string, instrumentCodes: string[]) => router.execute({
    principalUid: uid, sourceIp: "127.0.0.1",
    administrator: { principalRef: uid, capabilities: ["admin.household-data.read"] },
    request: { contractVersion: "household-query.v1", queryId: "batch", householdId: "house-1",
      query: "portfolio.get-dividend-projections.v1", payload: { instrumentCodes } },
  });
  const codes = ["069500", "005930"];
  await expect(query("a", ["005930", "005930"])).resolves.toMatchObject({ code: "INVALID_PAYLOAD" });
  await expect(query("a", codes)).resolves.toMatchObject({ kind: "success", data: { items: [
    { code: "069500", recentDividend: 88, dividendYield: null },
    { code: "005930", recentDividend: 88, dividendYield: 0 },
  ] } });
  expect(read).toHaveBeenCalledWith(expect.objectContaining({ householdId: "house-1", instrumentCodes: codes }));
  await expect(query("a", ["005930"])).resolves.toMatchObject({ code: "EXTERNAL_QUERY_RATE_LIMITED" });
  await expect(query("b", codes)).resolves.toMatchObject({ code: "EXTERNAL_QUERY_RATE_LIMITED" });
  expect(read).toHaveBeenCalledTimes(1);
  expect(yields).toHaveBeenCalledTimes(2);
  await expect(query("b", ["005930"])).resolves.toMatchObject({ kind: "success" });
});

it("[MARKET-001] combines published yield with stored dividends and retains the projection on provider failure", async () => {
  const projection = { code: '368590', name: 'ETF', recentDividend: 88, paymentDate: '2026-10-02', frequency: 1, dividendYield: null, annualDividendPerShare: 88, isEstimated: false as const, paymentEvents: [{ paymentDate: '2026-10-02', dividend: 88 }] };
  vi.spyOn(FirebasePortfolioDividendProjectionReader.prototype, 'read').mockResolvedValue(projection);
  const yieldReader = vi.spyOn(NaverDividendYieldReader.prototype, 'read').mockResolvedValue(0.64);
  const handler = createFirebaseHouseholdQueryRegistry({} as Firestore).get('portfolio.get-dividend-projection.v1')!;
  const context = {
    envelope: { contractVersion: 'household-query.v1' as const, queryId: 'query-1', householdId: 'house-1', query: 'portfolio.get-dividend-projection.v1', payload: { instrumentCode: '368590' } },
    principalUid: 'user-1', actor: { principalUid: 'user-1', householdId: 'house-1', actingMemberId: 'member-1', capabilities: [] },
  };
  expect(handler.usesExternalQueryQuota).toBe(true);
  await expect(handler.execute(context)).resolves.toEqual({ ...projection, dividendYield: 0.64 });
  yieldReader.mockRejectedValue(new Error('TIMEOUT'));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  await expect(handler.execute(context)).resolves.toEqual(projection);
  expect(warn).toHaveBeenCalledWith('DIVIDEND_YIELD_UNAVAILABLE');
});
