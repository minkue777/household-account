import { createHash } from "node:crypto";
import type { Firestore, QueryDocumentSnapshot } from "firebase-admin/firestore";
import { describe, expect, it, vi } from "vitest";
import { InMemoryFirestore } from "../../support/in-memory-firestore";
import { FirebaseRuntimeMigrationPlanBuilder } from "../../../src/adapters/firebase/migration/firebaseRuntimeMigrationPlanBuilder";
import { collectPortfolioPositionRuntimeMigration } from "../../../src/adapters/firebase/migration/collectors/portfolioPositionRuntimeMigrationCollector";
import { RUNTIME_MIGRATION_KIND, RUNTIME_MIGRATION_SCHEMA_SCOPE } from "../../../src/operations/migration/public";

function positionInput(overrides: Record<string, unknown> = {}) {
  const snapshot = { id: "holding", ref: { path: "stock_holdings/holding", parent: { id: "stock_holdings" } }, data: () => ({ householdId: "house", assetId: "pension", market: "KRX", stockCode: "368590", stockName: "RISE 미국나스닥100", quantity: 855, avgPrice: 20000, schemaVersion: 1, ...overrides, createdAt: "2025-01-01T00:00:00Z" }) } as unknown as QueryDocumentSnapshot;
  return {
    scope: { householdId: "house", projectId: "demo-test", migrationId: "migration", operatorId: "operator", migrationKind: RUNTIME_MIGRATION_KIND, schemaScope: RUNTIME_MIGRATION_SCHEMA_SCOPE } as const,
    mappings: { version: 1 as const, householdIdHash: createHash("sha256").update("house").digest("hex") },
    plannedAt: "2026-07-21T15:01:00.000Z", householdPath: "households/house",
    legacyAssets: [], legacyStocks: [snapshot], legacyCrypto: [],
    canonicalAssets: new Map([["pension", {}]]), loadExistingPositionPaths: async () => new Set<string>(),
  };
}

describe("T-HOLD-001 HOLD-004 이관 최초 수량 이력", () => {
  it("Position과 최초 관측 history를 함께 계획하고 금액을 중복 합산하지 않는다", async () => {
    const input = positionInput();
    const result = await collectPortfolioPositionRuntimeMigration(input);
    expect(result.unresolved).toEqual([]);
    expect(result.drafts).toHaveLength(2);
    expect(result.drafts.reduce((sum, draft) => sum + draft.amountInWon, 0)).toBe(17100000);
    const history = result.drafts.find(draft => draft.targetPath.includes("/positionHistory/"));
    expect(history).toMatchObject({ logicalCollection: "position-history", amountInWon: 0, targetData: { householdId: "house", assetId: "pension", positionId: "holding", quantity: 855, snapshotDate: "2026-07-22", observedAt: input.plannedAt, sourceVersion: 1, operation: "added" } });
    expect(history?.sourceFingerprint).toBe(result.drafts[0]?.sourceFingerprint);
    expect(await collectPortfolioPositionRuntimeMigration(input)).toEqual(result);
    const existing = new Set(["households/house/assets/pension/positions/holding"]);
    expect((await collectPortfolioPositionRuntimeMigration({ ...input, loadExistingPositionPaths: async () => existing })).drafts).toEqual([]);
  });

  it("가구 범위와 매핑을 통과한 경로만 읽고 대상 존재 여부를 우선한 뒤 원래 순서로 오류를 보고한다", async () => {
    const input = positionInput();
    const stock = (id: string, overrides: Record<string, unknown>) => ({
      id, ref: { path: "stock_holdings/" + id, parent: { id: "stock_holdings" } },
      data: positionInput(overrides).legacyStocks[0].data,
    } as unknown as QueryDocumentSnapshot);
    const legacyStocks = [
      stock("badSchema", { schemaVersion: 2 }),
      stock("market", { market: "" }),
      stock("unmapped", { assetId: "" }),
      stock("outside", { assetId: "outside" }),
      stock("existing", { market: "" }),
      stock("mapped", { assetId: "" }),
    ];
    const loadExistingPositionPaths = vi.fn(async (_paths: readonly string[]) => new Set(["households/house/assets/pension/positions/existing"]));
    const result = await collectPortfolioPositionRuntimeMigration({
      ...input, legacyStocks, legacyAssets: [stock("legacy", {})], loadExistingPositionPaths,
      mappings: { ...input.mappings, positionAssets: { mapped: "legacy" } },
    });
    expect(loadExistingPositionPaths.mock.calls).toEqual([[[
      "households/house/assets/pension/positions/market",
      "households/house/assets/pension/positions/existing",
      "households/house/assets/legacy/positions/mapped",
    ]]]);
    expect(result.unresolved.map(issue => issue.detailCode ?? issue.code)).toEqual([
      "SOURCE_SCHEMA_OUTSIDE_SCOPE", "POSITION_MARKET_MAPPING_REQUIRED", "POSITION_ASSET_MAPPING_REQUIRED", "ASSET_NOT_IN_SCOPE",
    ]);
    expect(result.drafts.map(draft => draft.sourcePath)).toEqual(["stock_holdings/mapped", "stock_holdings/mapped"]);
  });

  it("같은 주식·코인 경로는 한 번만 대조하며 400건 경계를 넘어도 누락된 보유와 이력만 합산한다", async () => {
    const memory = new InMemoryFirestore();
    const input = positionInput();
    const data = input.legacyStocks[0].data();
    memory.seed("households/house", { lifecycleState: "active" });
    memory.seed("households/house/assets/pension", {});
    for (let i = 0; i <= 400; i++) {
      const id = String(i).padStart(3, "0");
      memory.seed("stock_holdings/" + id, data);
      if (i < 400) memory.seed("households/house/assets/pension/positions/" + id, { quantity: 999 });
    }
    memory.seed("crypto_holdings/000", data);
    memory.seed("stock_holdings/foreign", { ...data, householdId: "another" });
    const reads = vi.spyOn(memory, "getAll");
    const builder = new FirebaseRuntimeMigrationPlanBuilder(memory as unknown as Firestore, "demo-test");
    const result = await builder.build(input);
    expect(reads.mock.calls.map(call => call.length - 1)).toEqual([400, 1]);
    for (const call of reads.mock.calls) expect(call.at(-1)).toEqual({ fieldMask: [] });
    expect(result.unresolved).toEqual([]);
    // 기본 홈 설정 1건과 보유 원본 1건에서 홈 설정, 보유, 최초 이력 3건을 만듭니다.
    expect(result.sourceSummary).toMatchObject({ count: 2, amountInWon: 17100000 });
    expect(result.expectedTargetSummary).toMatchObject({ count: 3, amountInWon: 17100000 });
    expect(result.candidates.map(candidate => candidate.sourcePath)).toEqual(["stock_holdings/400", "stock_holdings/400", "households/house"]);
    reads.mockRejectedValueOnce(new Error("position read failure"));
    await expect(builder.build(input)).rejects.toThrow("position read failure");
  });
  it.each([
    { quote: { currentPrice: 1200 }, expected: 3000, savedQuote: 1200 },
    { quote: { currentPrice: 0 }, expected: 0, savedQuote: 0 },
    { quote: {}, expected: 2500, savedQuote: undefined },
  ])("펀드의 1,000좌 단위와 0원·미수신 시세를 보존한다: $expected", async ({ quote, expected, savedQuote }) => {
    const input = positionInput({ quantity: 2500, priceScale: 1000, avgPrice: 1000, instrumentType: "fund", ...quote });
    const { drafts, unresolved } = await collectPortfolioPositionRuntimeMigration(input);
    expect(unresolved).toEqual([]);
    expect(drafts[0]).toMatchObject({ logicalCollection: "position", sourceAmountInWon: expected,
      amountInWon: expected, targetData: { priceScale: 1000 } });
    if (savedQuote === undefined) expect(drafts[0].targetData).not.toHaveProperty("lastQuote");
    else expect(drafts[0].targetData.lastQuote).toMatchObject({ priceInWon: savedQuote });
  });
});
