import type { Firestore } from "firebase-admin/firestore";
import { describe, expect, it, vi } from "vitest";
import { FirebaseDividendHoldingQuery } from "../../../src/adapters/firebase/portfolio/firebaseDividendHoldingQuery";
import { InMemoryFirestore } from "../../support/in-memory-firestore";

describe("Dividend discovery active Asset boundary", () => {
  it("excludes an active Position whose canonical parent is deleted, including stale legacy parent data", async () => {
    const memory = new InMemoryFirestore();
    for (const [id, lifecycleState] of [["active", "active"], ["deleted", "deleted"], ["tombstone", "active"]]) {
      memory.seed(`households/house/assets/${id}`, {
        householdId: "house", lifecycleState, ...(id === "tombstone" ? { deletedAt: "2026-12-01T00:00:00Z" } : {}),
      });
      memory.seed(`assets/${id}`, { householdId: "house", isActive: true });
      memory.seed(`households/house/assets/${id}/positions/etf`, { householdId: "house", assetId: id, market: "KRX", instrumentType: "etf", instrumentCode: "102110", instrumentName: "ETF", quantity: 3, lifecycleState: "active", aggregateVersion: 1 });
    }
    const queries = vi.spyOn(memory, "collectionGroup");
    const reads = vi.spyOn(memory, "getAll");
    const page = await new FirebaseDividendHoldingQuery(memory as unknown as Firestore).listActiveKrxEtfTargets({ limit: 10 });
    expect(queries.mock.calls).toEqual([["positions"]]);
    expect(reads.mock.calls.map(batch => batch.slice(0, -1).map(ref => ref.path).sort())).toEqual([
      ["households/house/assets/active", "households/house/assets/deleted", "households/house/assets/tombstone"],
    ]);
    expect(reads.mock.calls[0].at(-1)).toEqual({ fieldMask: ["lifecycleState", "deletedAt"] });
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.sourceAssetIds).toEqual(["active"]);
  });
});
