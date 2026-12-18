import { afterEach, describe, expect, it, vi } from "vitest";
import type { Firestore } from "firebase-admin/firestore";
import { FirebasePortfolioRuntimeStore } from "../../../src/adapters/firebase/portfolio/firebasePortfolioRuntimeStore";
import { privacyFirestore } from "../../../src/adapters/firebase/privacy/householdPrivacy";
import { createPortfolioRuntimeApplication } from "../../../src/contexts/portfolio/core/application/portfolioRuntimeApplication";
import type { PortfolioCommandMetadata, PortfolioMarketQuotePort } from "../../../src/contexts/portfolio/core/application/ports/out/portfolioRuntimeStorePort";
import { InMemoryFirestore } from "../../support/in-memory-firestore";

const metadata: PortfolioCommandMetadata = { householdId: "house-1", principalUid: "uid-1", actorMemberId: "member-1", commandId: "refresh-1", idempotencyKey: "refresh-1", commandName: "portfolio.refresh-market-values.v1", payloadFingerprint: "payload-1", occurredAt: "2026-09-07T00:00:00Z" };
const quote = { kind: "success", quote: { priceInWon: 1000, observedAt: metadata.occurredAt, provider: "test" } } as const;

function fixture(codes: readonly string[], gold = false) {
  const memory = new InMemoryFirestore();
  memory.seed("households/house-1/assets/stock", { householdId: "house-1", type: "stock", name: "Account", currency: "KRW", currentBalance: 0, aggregateVersion: 1, lifecycleState: "active" });
  codes.forEach((code, index) => memory.seed(`households/house-1/assets/stock/positions/position-${index}`, {
    householdId: "house-1", assetId: "stock", positionKind: "stock", instrumentType: "stock", market: "KRX", instrumentCode: code,
    instrumentName: code, quantity: 1, averagePriceInWon: 100, priceScale: 1, lifecycleState: "active", aggregateVersion: 1,
  }));
  if (gold) memory.seed("households/house-1/assets/gold", { householdId: "house-1", type: "gold", subType: "physical", name: "Gold", currency: "KRW", currentBalance: 100, quantity: 1, aggregateVersion: 1, lifecycleState: "active" });
  return memory;
}

function application(memory: InMemoryFirestore, marketQuotes: PortfolioMarketQuotePort) {
  return createPortfolioRuntimeApplication({ store: new FirebasePortfolioRuntimeStore(memory as unknown as Firestore), marketQuotes });
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe("market refresh distinct quote scheduling", () => {
  it("시세 조회·확정 두 단계에서 자산과 보유 종목을 각각 한 번씩만 복사한다", async () => {
    const memory = fixture(Array(50).fill("A"));
    memory.seed("households/house-1", { encryptionVersion: 1, encryptedHouseholdKey: "wrapped" });
    const asset = "households/house-1/assets/stock";
    const originalBytes = memory.paths(asset).reduce((sum, path) => sum + Buffer.byteLength(JSON.stringify(memory.document(path))), 0);
    const sample = await memory.doc(asset).get();
    const data = vi.spyOn(Object.getPrototypeOf(sample) as typeof sample, "data");
    const result = await application(memory, { getQuote: async () => quote }).refreshMarketValues({ metadata, assetClass: "all" });
    expect(result).toMatchObject({ kind: "success", value: { refreshedCount: 50 } });
    const copies = data.mock.results.filter((_, index) => (data.mock.contexts[index] as typeof sample).ref.path.startsWith(asset));
    expect(copies).toHaveLength(2 * 51);
    const bytes = copies.reduce((sum, item) => sum + Buffer.byteLength(JSON.stringify(item.value)), 0);
    expect(bytes).toBe(originalBytes * 2);
  });

  it.each([true, false])("보호 설정 %s에서 시세 확정 전 추가로 가구를 조회하지 않고 기존 평문을 보존하거나 보호한다", async protectedHouse => {
    const memory = fixture(Array(50).fill("A"));
    const root = "households/house-1";
    memory.seed(root, protectedHouse ? { encryptionVersion: 1, encryptedHouseholdKey: "wrapped" } : { lifecycleState: "active" });
    const unwrap = vi.fn(async () => Buffer.alloc(32, 1));
    const db = privacyFirestore(memory as unknown as Firestore, { wrap: async () => "wrapped", unwrap });
    const store = new FirebasePortfolioRuntimeStore(db);
    const runtime = createPortfolioRuntimeApplication({ store, marketQuotes: { getQuote: async () => quote } });
    const house = memory.doc(root);
    const get = vi.spyOn(Object.getPrototypeOf(house) as typeof house, "get");
    const write = vi.spyOn(memory, "write");
    const result = await runtime.refreshMarketValues({ metadata, assetClass: "all" });
    expect(result).toMatchObject({ kind: "success", value: { refreshedCount: 50 } });
    const changes = write.mock.calls.filter(([path]) => path.includes("/positions/")).map(([, value]) => value);
    const reads = memory.transactionReads().filter(read => read.path === root);
    expect(reads).toHaveLength(0);
    expect(get.mock.contexts.filter(doc => (doc as typeof house).path === root)).toHaveLength(1);
    expect(changes).toHaveLength(50);
    expect(unwrap).toHaveBeenCalledTimes(protectedHouse ? 1 : 0);
    for (const value of changes) {
      if (protectedHouse) expect(value["privateFieldsV1.quantity"]).toEqual(expect.any(String));
      else expect(Object.keys(value).sort()).toEqual(["aggregateVersion", "currentPrice", "lastQuote", "updatedAt"]);
    }
    const stock = root + "/assets/stock/positions/position-0";
    expect((await db.doc(stock).get()).data()).toMatchObject({ quantity: 1, averagePriceInWon: 100, lastQuote: quote.quote });
  });

  it.each(["physical-gold", "all"] as const)("시세 갱신 %s 경로는 저장할 때만 소유자를 읽고 실물 금 단독 갱신은 종목을 읽지 않는다", async assetClass => {
    const memory = fixture(["A", "B"], true);
    const base = "households/house-1";
    const goldPath = base + "/assets/gold";
    memory.seed(goldPath, { ...memory.document(goldPath), owner: "Child" });
    memory.seed(base + "/assetOwnerProfiles/profile-child", {
      householdId: "house-1", displayName: "Child", lifecycleState: "active",
    });
    const getQuote = vi.fn<PortfolioMarketQuotePort["getQuote"]>(async () => {
      expect(memory.transactionReads().some(({ path }) => path.endsWith("/assetOwnerProfiles"))).toBe(false);
      return quote;
    });
    const result = await application(memory, { getQuote }).refreshMarketValues({ metadata, assetClass });
    const expected = assetClass === "all" ? 3 : 1;
    expect(result).toMatchObject({ kind: "success", value: { targetCount: expected, refreshedCount: expected } });
    expect(getQuote).toHaveBeenCalledTimes(expected);
    const reads = memory.transactionReads().map(({ path }) => path);
    expect(reads.filter(path => path.endsWith("/assetOwnerProfiles"))).toHaveLength(1);
    expect(reads.filter(path => path === "positions")).toHaveLength(assetClass === "all" ? 2 : 0);
    expect(memory.document(goldPath)).toMatchObject({
      ownerRef: { kind: "profile", profileId: "profile-child" }, currentBalance: 1000,
    });
    expect(memory.document(base + "/assets/stock")).toMatchObject({ currentBalance: assetClass === "all" ? 2000 : 0 });
  });

  it("여러 계좌에서 같은 종목을 조회해도 수량별 평가액과 실물 금이 각각 반영된다", async () => {
    const memory = fixture(["A", "A"], true);
    const base = "households/house-1/assets/";
    memory.seed(base + "other", { ...memory.document(base + "stock"), name: "Other" });
    memory.seed(base + "other/positions/other-position", {
      ...memory.document(base + "stock/positions/position-0"), assetId: "other", quantity: 3,
    });
    const getQuote = vi.fn<PortfolioMarketQuotePort["getQuote"]>(async () => quote);
    await expect(application(memory, { getQuote }).refreshMarketValues({ metadata, assetClass: "all" }))
      .resolves.toMatchObject({ kind: "success", value: { refreshedCount: 4, targetCount: 4 } });
    expect(getQuote).toHaveBeenCalledTimes(2);
    expect(memory.document(base + "stock")).toMatchObject({ currentBalance: 2000, aggregateVersion: 2 });
    expect(memory.document(base + "other")).toMatchObject({ currentBalance: 3000, aggregateVersion: 2 });
    expect(memory.document(base + "gold")).toMatchObject({ currentBalance: 1000, aggregateVersion: 2 });
  });

  it.each([false, true])("keeps the lease until the actual commit settles and releases once (commit fails: %s)", async failCommit => {
    const memory = fixture(["A"]);
    const commitReady = deferred();
    const finishCommit = deferred();
    const runTransaction = memory.runTransaction.bind(memory);
    let paused = false;
    memory.runTransaction = async operation => runTransaction(async transaction => {
      const result = await operation(transaction);
      if (!paused && typeof result === "object" && result !== null && "kind" in result && result.kind === "committed") {
        paused = true;
        commitReady.resolve();
        await finishCommit.promise;
        if (failCommit) throw new Error("commit unavailable");
      }
      return result;
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const store = new FirebasePortfolioRuntimeStore(memory as unknown as Firestore);
    const release = vi.spyOn(store, "releaseRefreshLease");
    const getQuote = vi.fn<PortfolioMarketQuotePort["getQuote"]>(async () => quote);
    const runtime = createPortfolioRuntimeApplication({ store, marketQuotes: { getQuote } });
    const first = runtime.refreshMarketValues({ metadata, assetClass: "all" });
    await commitReady.promise;
    const locks = () => memory.paths("households/house-1/operationLocks/").filter(path => !path.includes("cooldown"));
    try {
      expect(release).not.toHaveBeenCalled();
      expect(locks()).toHaveLength(1);
      expect(memory.document("households/house-1/assets/stock/positions/position-0")).not.toHaveProperty("lastQuote");
      await expect(application(memory, { getQuote }).refreshMarketValues({
        metadata: { ...metadata, principalUid: "uid-2", actorMemberId: "member-2", commandId: "refresh-2", idempotencyKey: "refresh-2", payloadFingerprint: "payload-2" },
        assetClass: "all",
      })).resolves.toMatchObject({ kind: "success", value: { skippedReason: "MARKET_REFRESH_IN_PROGRESS", refreshedCount: 0 } });
      expect(getQuote).toHaveBeenCalledTimes(1);
    } finally { finishCommit.resolve(); }
    const result = await first;
    expect(result).toMatchObject(failCommit ? { kind: "error", code: "PORTFOLIO_UOW_FAILED", retryable: true } : { kind: "success", value: { refreshedCount: 1 } });
    expect(release).toHaveBeenCalledTimes(1);
    expect(locks()).toHaveLength(0);
    expect(memory.document("households/house-1/assets/stock")).toMatchObject({ currentBalance: failCommit ? 0 : 1000 });
  });

  it("converts a rejected atomic operation to a retryable result and releases its lease exactly once", async () => {
    const memory = fixture(["A"]);
    const store = new FirebasePortfolioRuntimeStore(memory as unknown as Firestore);
    const atomicFailed = deferred();
    const finishHealth = deferred();
    vi.spyOn(store, "transact").mockImplementationOnce(async () => {
      atomicFailed.resolve();
      throw new Error("unexpected transaction rejection");
    });
    const release = vi.spyOn(store, "releaseRefreshLease");
    const runtime = createPortfolioRuntimeApplication({
      store,
      marketQuotes: { async getQuote() { return quote; } },
      providerHealth: { async recordRun() { await finishHealth.promise; throw new Error("health unavailable"); } },
    });
    const result = runtime.refreshMarketValues({ metadata, assetClass: "all" });
    await atomicFailed.promise;
    try {
      expect(release).not.toHaveBeenCalled();
      expect(memory.document("households/house-1/assets/stock")).toMatchObject({ currentBalance: 0 });
    } finally { finishHealth.resolve(); }
    await expect(result).resolves.toEqual({ kind: "error", code: "MARKET_REFRESH_FAILED", retryable: true });
    expect(release).toHaveBeenCalledTimes(1);
    expect(memory.paths("households/house-1/operationLocks/").filter(path => !path.includes("cooldown"))).toHaveLength(0);
    expect(memory.document("households/house-1/assets/stock")).toMatchObject({ currentBalance: 0 });
  });

  it.each([false, true])("persists valuation while health is pending and holds the lease until both settle (health fails: %s)", async failHealth => {
    const memory = fixture(["A"]);
    const store = new FirebasePortfolioRuntimeStore(memory as unknown as Firestore);
    const finishHealth = deferred();
    const committed = deferred();
    const transact = store.transact.bind(store);
    vi.spyOn(store, "transact").mockImplementation(async (...args) => {
      const result = await transact(...args);
      committed.resolve();
      return result;
    });
    const release = vi.spyOn(store, "releaseRefreshLease");
    const recordRun = vi.fn(async () => {
      await finishHealth.promise;
      if (failHealth) throw new Error("health unavailable");
    });
    const getQuote = vi.fn<PortfolioMarketQuotePort["getQuote"]>(async () => quote);
    const runtime = createPortfolioRuntimeApplication({ store, marketQuotes: { getQuote }, providerHealth: { recordRun } });
    let finished = false;
    const result = runtime.refreshMarketValues({ metadata, assetClass: "all" }).then(value => { finished = true; return value; });
    await committed.promise;
    try {
      expect(recordRun).toHaveBeenCalledTimes(1);
      expect(memory.document("households/house-1/assets/stock")).toMatchObject({ currentBalance: 1000, aggregateVersion: 2 });
      expect(finished).toBe(false);
      expect(release).not.toHaveBeenCalled();
      await expect(application(memory, { getQuote }).refreshMarketValues({
        metadata: { ...metadata, principalUid: "uid-2", commandId: "refresh-2", idempotencyKey: "refresh-2" },
        assetClass: "all",
      })).resolves.toMatchObject({ kind: "success", value: { skippedReason: "MARKET_REFRESH_IN_PROGRESS" } });
      expect(getQuote).toHaveBeenCalledTimes(1);
    } finally { finishHealth.resolve(); }
    await expect(result).resolves.toMatchObject({ kind: "success", value: { refreshedCount: 1, failedCount: 0 } });
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("isolates a synchronous health writer failure without dropping another provider or the valuation", async () => {
    const memory = fixture(["A"], true);
    const recordRun = vi.fn(() => Promise.resolve());
    recordRun.mockImplementationOnce(() => { throw new Error("health writer threw"); });
    const runtime = createPortfolioRuntimeApplication({
      store: new FirebasePortfolioRuntimeStore(memory as unknown as Firestore),
      marketQuotes: { async getQuote() { return quote; } },
      providerHealth: { recordRun },
    });
    await expect(runtime.refreshMarketValues({ metadata, assetClass: "all" })).resolves.toMatchObject({ kind: "success", value: { refreshedCount: 2, failedCount: 0 } });
    expect(recordRun).toHaveBeenCalledTimes(2);
    expect(memory.document("households/house-1/assets/stock")).toMatchObject({ currentBalance: 1000 });
    expect(memory.document("households/house-1/assets/gold")).toMatchObject({ currentBalance: 1000 });
  });

  it("uses five slots for distinct quotes and updates all fourteen positions/assets in two provider rounds", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(metadata.occurredAt));
    const memory = fixture(["A", "A", "A", "A", "B", "B", "C", "C", "D", "E", "F", "G", "H"], true);
    let active = 0;
    let maximum = 0;
    const getQuote = vi.fn<PortfolioMarketQuotePort["getQuote"]>(async () => {
      active += 1; maximum = Math.max(maximum, active);
      await new Promise(resolve => setTimeout(resolve, 100));
      active -= 1;
      return quote;
    });
    const startedAt = Date.now();
    let completedAfter: number | undefined;
    const result = application(memory, { getQuote }).refreshMarketValues({ metadata, assetClass: "all" }).then(value => { completedAfter = Date.now() - startedAt; return value; });
    await vi.advanceTimersByTimeAsync(0);
    expect(getQuote.mock.calls.map(([target]) => target.instrumentCode)).toEqual(["A", "B", "C", "D", "E"]);
    await vi.advanceTimersByTimeAsync(200);
    await expect(result).resolves.toEqual({ kind: "success", value: { refreshedCount: 14, targetCount: 14, retainedLastSuccessCount: 0, failedCount: 0 } });
    expect(completedAfter).toBe(200);
    expect(getQuote).toHaveBeenCalledTimes(9);
    expect(maximum).toBe(5);
    expect(memory.document("households/house-1/assets/stock")).toMatchObject({ currentBalance: 13000, aggregateVersion: 2 });
    expect(memory.document("households/house-1/assets/gold")).toMatchObject({ currentBalance: 1000, aggregateVersion: 2 });
    for (let index = 0; index < 13; index += 1) expect(memory.document(`households/house-1/assets/stock/positions/position-${index}`)).toMatchObject({ aggregateVersion: 2, lastQuote: quote.quote });
  });

  it("does not fetch the same instrument again when duplicate positions cross the fifty-item boundary", async () => {
    const memory = fixture(Array(51).fill("A"));
    const getQuote = vi.fn<PortfolioMarketQuotePort["getQuote"]>(async () => quote);
    await expect(application(memory, { getQuote }).refreshMarketValues({ metadata, assetClass: "all" })).resolves.toMatchObject({ kind: "success", value: { refreshedCount: 51, targetCount: 51, failedCount: 0 } });
    expect(getQuote).toHaveBeenCalledTimes(1);
    expect(memory.document("households/house-1/assets/stock")).toMatchObject({ currentBalance: 51000 });
    expect(memory.paths("households/house-1/assets/stock/positions/")).toHaveLength(51);
    expect(memory.paths("stock_holdings/")).toHaveLength(0);
  });

  it("keeps the market in the quote identity when two positions have the same instrument code", async () => {
    const memory = fixture(["SAME", "SAME"]);
    const path = "households/house-1/assets/stock/positions/position-1";
    memory.seed(path, { ...memory.document(path), market: "US" });
    const getQuote = vi.fn<PortfolioMarketQuotePort["getQuote"]>(async target => ({ ...quote, quote: { ...quote.quote, priceInWon: target.market === "US" ? 2000 : 1000 } }));
    await application(memory, { getQuote }).refreshMarketValues({ metadata, assetClass: "all" });
    expect(getQuote).toHaveBeenCalledTimes(2);
    expect(memory.document("households/house-1/assets/stock")).toMatchObject({ currentBalance: 3000 });
  });

  it("shares the three-attempt retry budget and resumes only failed positions from a partial receipt", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(metadata.occurredAt));
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const memory = fixture(["A", "A", "A", "B", "B"]);
    let failed = true;
    const getQuote = vi.fn<PortfolioMarketQuotePort["getQuote"]>(async target => failed && target.instrumentCode === "A" ? { kind: "failure", code: "TIMEOUT", retryable: true } : quote);
    const runtime = application(memory, { getQuote });
    const first = runtime.refreshMarketValues({ metadata, assetClass: "all" });
    await vi.advanceTimersByTimeAsync(1000);
    await expect(first).resolves.toMatchObject({ kind: "success", value: { refreshedCount: 2, failedCount: 3, completedTargetKeys: ["position:position-3", "position:position-4"], failedTargets: expect.arrayContaining([expect.objectContaining({ positionId: "position-0" })]) } });
    expect(getQuote.mock.calls.filter(([target]) => target.instrumentCode === "A")).toHaveLength(3);
    expect(getQuote.mock.calls.filter(([target]) => target.instrumentCode === "B")).toHaveLength(1);
    failed = false;
    await expect(runtime.refreshMarketValues({ metadata, assetClass: "all" })).resolves.toMatchObject({ kind: "success", value: { refreshedCount: 3, targetCount: 5, failedCount: 0 } });
    expect(getQuote.mock.calls.filter(([target]) => target.instrumentCode === "A")).toHaveLength(4);
    expect(getQuote.mock.calls.filter(([target]) => target.instrumentCode === "B")).toHaveLength(1);
    expect(memory.document("households/house-1/assets/stock")).toMatchObject({ currentBalance: 5000 });
    await runtime.refreshMarketValues({ metadata, assetClass: "all" });
    expect(getQuote).toHaveBeenCalledTimes(5);
  });
});
