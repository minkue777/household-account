import { logger } from "firebase-functions";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHouseholdQueryRouter } from "../../src/bootstrap/queries/householdQueryRouter";
import { ledgerReadTimingQuery } from "../../src/bootstrap/queries/ledgerReadTimingQuery";

const payload = {
  operation: "search", platform: "android", result: "success", source: "device",
  totalMs: 100, readMs: 90, requestMs: 85, decryptMs: 70, renderMs: 10,
  firstInputMs: 600_000, latestInputMs: 0, firstPageMs: 58, maxPageMs: 58, pages: 1_000, kib: 1_000_000,
};
const request = {
  contractVersion: "household-query.v1", query: "ledger.report-read-timing.v1",
  queryId: "sensitive-query-id", householdId: "sensitive-household", payload,
};
const router = createHouseholdQueryRouter({
  handlers: new Map([[request.query, ledgerReadTimingQuery]]),
  memberships: {
    async resolveActor({ principalUid, householdId }) {
      if (principalUid === "admin" || householdId !== request.householdId) return { kind: "forbidden" };
      return { kind: "active", actor: { principalUid, householdId, actingMemberId: "sensitive-member",
        capabilities: principalUid === "sensitive-uid" ? ["household.read"] : [] } };
    },
  },
});
const report = (data: Record<string, unknown>) =>
  router.execute({ principalUid: "sensitive-uid", request: { ...request, payload: data } });

describe("원장 조회 시간 보고", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("겹치는 구간과 상한을 허용하고 식별자 없이 허용된 수치와 분류만 기록한다", async () => {
    const logs = vi.spyOn(logger, "info").mockImplementation(() => {});
    const samples = [payload,
      { ...payload, operation: "statistics", platform: "ios-pwa", result: "failure", source: "server" },
      { ...payload, platform: "web", result: "cancelled", source: "unknown", pages: 0, kib: 0 },
      { ...payload, source: "firestore" }, { ...payload, source: "cache" }];
    for (const data of samples) {
      await expect(report(data)).resolves.toEqual({ kind: "success", queryId: request.queryId, data: { recorded: true } });
    }
    expect(logs.mock.calls).toEqual(samples.map(data => ["ledger-read-timing", { schemaVersion: "ledger-read-timing.v1", ...data }]));
  });

  it("누락, 검색문·금액 등 추가 입력, 범위 및 자료형 위반은 기록하지 않는다", async () => {
    const logs = vi.spyOn(logger, "info").mockImplementation(() => {});
    const rejected = { kind: "error", code: "INVALID_PAYLOAD" };
    for (const [name, value] of Object.entries(payload)) {
      const missing: Record<string, unknown> = { ...payload };
      delete missing[name];
      await expect(report(missing)).resolves.toMatchObject(rejected);
      const invalid = typeof value === "number"
        ? [-1, 0.5, NaN, Infinity, "0", name === "pages" ? 1001 : name === "kib" ? 1000001 : 600001]
        : [null, "임의 문자열", [value]];
      for (const bad of invalid) await expect(report({ ...payload, [name]: bad })).resolves.toMatchObject(rejected);
    }
    await expect(report({ ...payload, search: "검색어", amount: 1000 })).resolves.toMatchObject(rejected);
    const { source, ...rest } = payload;
    await expect(report({ ...rest, queryId: source })).resolves.toMatchObject(rejected);
    expect(logs).not.toHaveBeenCalled();
  });

  it("미인증·관리자 대리·다른 가구·조회 권한 누락은 기록하지 않는다", async () => {
    const logs = vi.spyOn(logger, "info").mockImplementation(() => {});
    for (const principalUid of [undefined, "admin", "revoked"]) {
      await expect(router.execute({ principalUid, request,
        administrator: { principalRef: "admin", capabilities: ["admin.household-data.read"] } }))
        .resolves.toMatchObject({ kind: "error" });
    }
    await expect(router.execute({ principalUid: "sensitive-uid", request: { ...request, householdId: "other" } }))
      .resolves.toMatchObject({ kind: "error", code: "FORBIDDEN" });
    expect(logs).not.toHaveBeenCalled();
  });
});
