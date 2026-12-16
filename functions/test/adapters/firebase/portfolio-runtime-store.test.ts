import type * as firestore from "firebase-admin/firestore";
import { afterEach, describe, expect, it, vi } from "vitest";

import { FirebasePortfolioRuntimeStore } from "../../../src/adapters/firebase/portfolio/firebasePortfolioRuntimeStore";
import { createPortfolioRuntimeApplication } from "../../../src/contexts/portfolio/core/application/portfolioRuntimeApplication";
import type {
  PortfolioCommandMetadata,
  PortfolioMarketQuotePort,
  PortfolioMarketQuoteResult,
  PortfolioMarketTarget,
  PortfolioProviderHealthPort,
  PortfolioProviderRunObservation,
} from "../../../src/contexts/portfolio/core/application/ports/out/portfolioRuntimeStorePort";
import { InMemoryFirestore } from "../../support/in-memory-firestore";

function command(
  sequence: number,
  commandName: string,
  payloadFingerprint = `payload-${sequence}`,
): PortfolioCommandMetadata {
  return {
    householdId: "house-1",
    principalUid: "uid-1",
    actorMemberId: "member-1",
    commandId: `command-${sequence}`,
    idempotencyKey: `idempotency-${sequence}`,
    commandName,
    payloadFingerprint,
    occurredAt: `2026-07-21T0${Math.min(sequence, 9)}:00:00.000Z`,
  };
}

class FixedMarketQuotes implements PortfolioMarketQuotePort {
  readonly calls = new Map<string, number>();

  constructor(
    private readonly resolve: (
      target: PortfolioMarketTarget,
    ) => PortfolioMarketQuoteResult,
  ) {}

  async getQuote(
    target: PortfolioMarketTarget,
  ): Promise<PortfolioMarketQuoteResult> {
    this.calls.set(
      target.instrumentCode,
      (this.calls.get(target.instrumentCode) ?? 0) + 1,
    );
    return this.resolve(target);
  }
}

const unavailableQuotes = new FixedMarketQuotes(() => ({
  kind: "failure",
  code: "MARKET_UNAVAILABLE",
  retryable: true,
}));

function application(
  memory: InMemoryFirestore,
  marketQuotes: PortfolioMarketQuotePort = unavailableQuotes,
  providerHealth?: PortfolioProviderHealthPort,
) {
  return createPortfolioRuntimeApplication({
    store: new FirebasePortfolioRuntimeStore(
      memory as unknown as firestore.Firestore,
    ),
    marketQuotes,
    ...(providerHealth === undefined ? {} : { providerHealth }),
  });
}

async function createStockAsset(
  memory: InMemoryFirestore,
  sequence = 1,
): Promise<string> {
  const result = await application(memory).createAsset({
    metadata: command(sequence, "portfolio.create-asset.v1"),
    asset: {
      name: "Investment account",
      type: "stock",
      ownerRef: { kind: "household" },
      currency: "KRW",
      currentBalance: 0,
      memo: "",
      order: 0,
      isActive: true,
    },
  });
  expect(result.kind).toBe("success");
  if (result.kind !== "success") throw new Error(result.code);
  return result.value.assetId as string;
}

describe("Firebase portfolio runtime store", () => {
  afterEach(() => vi.restoreAllMocks());
  it.each([
    [{ ownerRef: { kind: "profile", profileId: "missing" }, currentBalance: -1 }, "INVALID_OWNER_REF"],
    [{ currentBalance: -1, quantity: -1, memo: 10 }, "INVALID_MONEY"],
    [{ quantity: -1, memo: 10, recurringContributionAmount: -1 }, "INVALID_QUANTITY"],
    [{ memo: 10, recurringContributionAmount: -1 }, "INVALID_MEMO"],
    [{ recurringContributionAmount: -1, loanInterestRate: -1 }, "INVALID_AUTOMATION_AMOUNT"],
    [{ loanInterestRate: -1, recurringContributionDay: 32 }, "INVALID_LOAN_INTEREST_RATE"],
    [{ lastAutoContributionMonth: 1, loanRepaymentMethod: 1 }, "INVALID_AUTOMATION_CHECKPOINT"],
  ])("자산 생성·수정은 먼저 검사하던 실패 %s를 반환하고 업무 자료는 저장하지 않는다", async (changes, code) => {
    const memory = new InMemoryFirestore();
    const runtime = application(memory);
    const assetId = await createStockAsset(memory);
    const writes = vi.spyOn(memory, "write");
    await expect(runtime.createAsset({
      metadata: command(2, "portfolio.create-asset.v1"),
      asset: { name: "계좌", type: "stock", currentBalance: 0, ...changes },
    })).resolves.toEqual({ kind: "error", code });
    await expect(runtime.updateAsset({
      metadata: command(3, "portfolio.update-asset.v1"),
      assetId, expectedVersion: 1, changes,
    })).resolves.toEqual({ kind: "error", code });
    expect(writes.mock.calls.every(([path]) => path.startsWith("commandReceipts/portfolio/receipts/"))).toBe(true);
  });

  it.each([
    [{ stockCode: "", stockName: "", quantity: -1 }, "POSITION_INSTRUMENT_REQUIRED"],
    [{ quantity: -1, avgPrice: -1, currentPrice: -1 }, "INVALID_QUANTITY"],
    [{ avgPrice: -1, currentPrice: -1 }, "INVALID_AVERAGE_PRICE"],
    [{ currentPrice: -1, instrumentType: "invalid" }, "INVALID_CURRENT_PRICE"],
    [{ instrumentType: "invalid" }, "INVALID_INSTRUMENT"],
    [{ instrumentType: "fund", stockCode: "FUND:K55301EW0012", priceScale: 1 }, "INVALID_PRICE_SCALE"],
    [{ instrumentType: "fund", stockCode: "539500" }, "FUND_CLASS_CODE_MISMATCH"],
    [{ market: "KOFIA_FUND", stockCode: "FUND:K55301EW0012", instrumentType: "stock" }, "INVALID_INSTRUMENT_MARKET"],
  ])("보유종목 입력은 먼저 검사하던 실패 %s를 반환하고 계좌도 변경하지 않는다", async (changes, code) => {
    const memory = new InMemoryFirestore();
    const runtime = application(memory);
    const assetId = await createStockAsset(memory);
    const writes = vi.spyOn(memory, "write");
    await expect(runtime.addPosition({
      metadata: command(2, "portfolio.add-position.v1"), assetId, positionKind: "stock", expectedAssetVersion: 1,
      position: { stockCode: "005930", stockName: "삼성전자", market: "KRX", quantity: 1, ...changes },
    })).resolves.toEqual({ kind: "error", code });
    expect(writes.mock.calls.every(([path]) => path.startsWith("commandReceipts/portfolio/receipts/"))).toBe(true);
  });

  it("자산 추가 순서가 지정되면 기존 자산 목록을 읽지 않고 중복 확인과 기본 순서를 보존한다", async () => {
    const memory = new InMemoryFirestore();
    const runtime = application(memory);
    const base = "households/house-1/assets";
    for (const [id, lifecycleState] of [["one", "active"], ["two", "active"], ["old", "deleted"]]) {
      memory.seed(`${base}/${id}`, {
        householdId: "house-1", name: id, type: "savings", currentBalance: 500, lifecycleState,
      });
    }
    const metadata = command(1, "portfolio.create-asset.v1");
    const asset = { type: "savings", name: "통장", currentBalance: 100, ownerRef: { kind: "household" } };
    const request = { metadata, asset: { ...asset, order: 17 } };
    const result = await runtime.createAsset(request);
    if (result.kind !== "success") throw new Error(result.code);
    const path = base + "/" + result.value.assetId;
    expect(memory.transactionReads().map(read => read.path)).not.toContain(base);
    expect(memory.transactionReads().map(read => read.path)).toContain(path);
    expect(memory.document(path)).toMatchObject({ order: 17 });
    await expect(runtime.createAsset(request)).resolves.toEqual(result);
    await expect(runtime.createAsset({
      ...request, metadata: { ...metadata, idempotencyKey: "new-attempt" },
    })).resolves.toMatchObject({ kind: "error", code: "ASSET_ALREADY_EXISTS" });
    const next = await runtime.createAsset({ metadata: command(2, metadata.commandName), asset });
    if (next.kind !== "success") throw new Error(next.code);
    expect(memory.document(base + "/" + next.value.assetId)).toMatchObject({ order: 3 });
  });

  it.each(["active", "needs-attention", "suspended", "recovering-before-stop"])("metadata 편집은 %s 자동화 계획과 보유종목을 읽거나 쓰지 않는다", async status => {
    const memory = new InMemoryFirestore();
    const runtime = application(memory);
    const created = await runtime.createAsset({ metadata: command(1, "portfolio.create-asset.v1"), asset: { name: "적금", type: "savings", subType: "installment", ownerRef: { kind: "household" }, currency: "KRW", currentBalance: 100000, order: 0, memo: "", recurringContributionAmount: 10000, recurringContributionDay: 10 } });
    if (created.kind !== "success") throw new Error(created.code);
    const assetId = String(created.value.assetId);
    const planPath = `households/house-1/assetAutomationPlans/${assetId}_savings-contribution`;
    memory.seed(planPath, { ...memory.document(planPath), status, attentionCode: "REQUIRES_REVIEW", stopEffectiveAt: "2026-07-20T00:00:00Z" });
    const before = memory.document(planPath);
    memory.clearTransactionReads();
    const writes = vi.spyOn(memory, "write");
    const request = { metadata: command(2, "portfolio.update-asset.v1"), assetId, expectedVersion: 1, changes: { name: "이름 변경", memo: "설명", icon: "bank", currentBalance: 200000 } };
    await expect(runtime.updateAsset(request)).resolves.toMatchObject({ kind: "success" });
    expect(memory.transactionReads()).toHaveLength(3); // receipt, canonical asset, owner profiles
    expect(memory.transactionReads().some(({ path }) => /positions|holdings|assetAutomation/.test(path))).toBe(false);
    expect(writes.mock.calls.some(([path]) => /positions|holdings|assetAutomation/.test(path))).toBe(false);
    expect(memory.document(planPath)).toEqual(before);
    expect(memory.document(`households/house-1/assets/${assetId}`)).toMatchObject({ name: "이름 변경", currentBalance: 200000, aggregateVersion: 2 });
    await runtime.updateAsset(request);
    expect(memory.document(planPath)).toEqual(before);
    expect(memory.document(`households/house-1/assets/${assetId}`)?.aggregateVersion).toBe(2);
  });

  it.each(["needs-attention", "suspended", "recovering-before-stop"])("동일한 자동화 설정 patch는 %s 상태와 revision을 보존한다", async status => {
    const memory = new InMemoryFirestore();
    const runtime = application(memory);
    const created = await runtime.createAsset({ metadata: command(1, "portfolio.create-asset.v1"), asset: { name: "적금", type: "savings", subType: "installment", ownerRef: { kind: "household" }, currency: "KRW", currentBalance: 100000, order: 0, memo: "", recurringContributionAmount: 10000, recurringContributionDay: 10 } });
    if (created.kind !== "success") throw new Error(created.code);
    const assetId = String(created.value.assetId);
    const path = `households/house-1/assetAutomationPlans/${assetId}_savings-contribution`;
    memory.seed(path, { ...memory.document(path), status });
    const before = memory.document(path);
    const writes = vi.spyOn(memory, "write");
    await expect(runtime.updateAsset({ metadata: command(2, "portfolio.update-asset.v1"), assetId, expectedVersion: 1, changes: { recurringContributionAmount: 10000, recurringContributionDay: 10 } })).resolves.toMatchObject({ kind: "success" });
    expect(memory.document(path)).toEqual(before);
    expect(writes.mock.calls.some(([key]) => key.includes("assetAutomation"))).toBe(false);
  });

  it("실제 설정 수정은 새 revision을 만들되 최초 적용월과 needs-attention의 overdue를 바꾸지 않는다", async () => {
    const memory = new InMemoryFirestore();
    const runtime = application(memory);
    const created = await runtime.createAsset({ metadata: command(1, "portfolio.create-asset.v1"), asset: { name: "적금", type: "savings", subType: "installment", ownerRef: { kind: "household" }, currency: "KRW", currentBalance: 100000, order: 0, memo: "", recurringContributionAmount: 10000, recurringContributionDay: 10 } });
    if (created.kind !== "success") throw new Error(created.code);
    const assetId = String(created.value.assetId);
    const path = `households/house-1/assetAutomationPlans/${assetId}_savings-contribution`;
    memory.seed(path, { ...memory.document(path), status: "needs-attention", nextDueDate: "2026-08-10" });
    const before = memory.document(path)!;
    await expect(runtime.updateAsset({ metadata: { ...command(2, "portfolio.update-asset.v1"), occurredAt: "2026-09-17T00:00:00Z" }, assetId, expectedVersion: 1, changes: { recurringContributionAmount: 20000, recurringContributionDay: 25 } })).resolves.toMatchObject({ kind: "success" });
    expect(memory.document(path)).toMatchObject({ status: "active", amountInWon: 20000, configuredDay: 25, currentRevision: 2, nextDueDate: "2026-08-10", firstActivatedOn: before.firstActivatedOn, firstApplicableMonth: before.firstApplicableMonth, activationMonthDisposition: before.activationMonthDisposition });
    expect(memory.document(`households/house-1/assetAutomationPlanRevisions/${assetId}_savings-contribution_1`)).toMatchObject({ amountInWon: 10000, configuredDay: 10 });
    expect(memory.document(`households/house-1/assetAutomationPlanRevisions/${assetId}_savings-contribution_2`)).toMatchObject({ amountInWon: 20000, configuredDay: 25 });
  });

  it("rejects the whole valuation intent if an Asset changes while quotes are fetched", async () => {
    const memory = new InMemoryFirestore();
    const assetId = await createStockAsset(memory);
    const path = `households/house-1/assets/${assetId}`;
    memory.seed(`${path}/positions/position`, { householdId: "house-1", assetId, positionKind: "stock", instrumentType: "stock", market: "KRX", instrumentCode: "005930", instrumentName: "삼성", quantity: 1, averagePriceInWon: 100, priceScale: 1, lifecycleState: "active", aggregateVersion: 1 });
    const quotes = new FixedMarketQuotes(() => {
      memory.seed(path, { ...memory.document(path), aggregateVersion: 2, memo: "concurrent" });
      return { kind: "success", quote: { priceInWon: 1000, provider: "test", observedAt: "2026-07-21T00:00:00Z" } };
    });
    await expect(application(memory, quotes).refreshMarketValues({ metadata: command(2, "portfolio.refresh-market-values.v1"), assetClass: "all" })).resolves.toEqual({ kind: "error", code: "VALUATION_VERSION_MISMATCH", retryable: true });
    expect(memory.document(`${path}/positions/position`)).not.toHaveProperty("lastQuote");
    expect(memory.document(path)).toMatchObject({ aggregateVersion: 2, currentBalance: 0, memo: "concurrent" });
  });

  it("records an included activation month once with zero balance delta", async () => {
    const memory = new InMemoryFirestore();
    const runtime = application(memory);
    const result = await runtime.createAsset({ metadata: command(1, "portfolio.create-asset.v1"), asset: { name: "적금", type: "savings", subType: "installment", ownerRef: { kind: "household" }, currency: "KRW", currentBalance: 100000, order: 0, memo: "", isActive: true, recurringContributionAmount: 10000, recurringContributionDay: 10 } });
    expect(result.kind).toBe("success");
    if (result.kind !== "success") throw new Error(result.code);
    const assetId = String(result.value.assetId);
    const executions = memory.paths("households/house-1/assetAutomationExecutions/").map(path => memory.document(path));
    expect(executions).toEqual([expect.objectContaining({ assetId, targetMonth: "2026-07", appliedAmountInWon: 0, balanceDeltaInWon: 0, status: "included", reason: "included-in-current-balance" })]);
    expect(memory.document(`households/house-1/assets/${assetId}`)).toMatchObject({ currentBalance: 100000 });
  });

  it("keeps overdue automation runnable through the original stop instant", async () => {
    const memory = new InMemoryFirestore();
    const runtime = application(memory);
    const created = await runtime.createAsset({ metadata: { ...command(1, "portfolio.create-asset.v1"), occurredAt: "2026-07-01T00:00:00Z" }, asset: { name: "적금", type: "savings", subType: "installment", ownerRef: { kind: "household" }, currency: "KRW", currentBalance: 100000, order: 0, memo: "", isActive: true, recurringContributionAmount: 10000, recurringContributionDay: 10 } });
    if (created.kind !== "success") throw new Error(created.code);
    const assetId = String(created.value.assetId);
    await runtime.updateAsset({ metadata: command(2, "portfolio.update-asset.v1"), assetId, expectedVersion: 1, changes: { recurringContributionAmount: 0, recurringContributionDay: 0 } });
    expect(memory.document(`households/house-1/assetAutomationPlans/${assetId}_savings-contribution`)).toMatchObject({ status: "recovering-before-stop", stopEffectiveAt: command(2, "x").occurredAt, statusAfterRecovery: "suspended", nextDueDate: "2026-07-10", amountInWon: 10000 });
  });

  it("reports an unresolved market failure when a target has never had a successful quote", async () => {
    const memory = new InMemoryFirestore();
    const assetId = await createStockAsset(memory);
    memory.seed(`households/house-1/assets/${assetId}/positions/unpriced`, {
      householdId: "house-1", assetId, positionKind: "stock", instrumentType: "stock", market: "KRX",
      instrumentCode: "005930", instrumentName: "Samsung", quantity: 1, averagePrice: 0, priceScale: 1,
      lifecycleState: "active", aggregateVersion: 1, updatedAt: "2026-07-21T00:00:00Z",
    });
    const quotes = new FixedMarketQuotes(() => ({ kind: "failure", code: "INVALID_PROVIDER_DATA", retryable: false }));
    await expect(application(memory, quotes).refreshMarketValues({ metadata: command(2, "portfolio.refresh-market-values.v1"), assetClass: "all" })).resolves.toMatchObject({ kind: "success", value: { refreshedCount: 0, targetCount: 1, retainedLastSuccessCount: 0, failedCount: 1 } });
    expect(memory.document(`households/house-1/assets/${assetId}/positions/unpriced`)).not.toHaveProperty("lastQuote");
    const recoveredQuotes = new FixedMarketQuotes(() => ({ kind: "success", quote: { priceInWon: 1000, provider: "recovered", observedAt: "2026-07-21T03:00:00Z" } }));
    await expect(application(memory, recoveredQuotes).refreshMarketValues({ metadata: command(2, "portfolio.refresh-market-values.v1"), assetClass: "all" })).resolves.toMatchObject({ kind: "success", value: { refreshedCount: 1, targetCount: 1, failedCount: 0 } });
    expect(memory.document(`households/house-1/assets/${assetId}/positions/unpriced`)).toMatchObject({ lastQuote: { priceInWon: 1000 } });
    await application(memory, recoveredQuotes).refreshMarketValues({ metadata: command(2, "portfolio.refresh-market-values.v1"), assetClass: "all" });
    expect(recoveredQuotes.calls.get("005930")).toBe(1);
  });

  it("retries only the unresolved target of a partially committed refresh", async () => {
    const memory = new InMemoryFirestore();
    const assetId = await createStockAsset(memory);
    for (const instrumentCode of ["005930", "000660"]) memory.seed(`households/house-1/assets/${assetId}/positions/${instrumentCode}`, {
      householdId: "house-1", assetId, positionKind: "stock", instrumentType: "stock", market: "KRX",
      instrumentCode, instrumentName: instrumentCode, quantity: 1, averagePrice: 0, priceScale: 1,
      lifecycleState: "active", aggregateVersion: 1, updatedAt: "2026-07-21T00:00:00Z",
    });
    let recovered = false;
    const quotes = new FixedMarketQuotes(target => target.instrumentCode === "000660" && !recovered
      ? { kind: "failure", code: "INVALID_PROVIDER_DATA", retryable: false }
      : { kind: "success", quote: { priceInWon: 1000, provider: "test-provider", observedAt: "2026-07-21T03:00:00Z" } });
    const request = { metadata: command(2, "portfolio.refresh-market-values.v1"), assetClass: "all" as const };
    await expect(application(memory, quotes).refreshMarketValues(request)).resolves.toMatchObject({ kind: "success", value: { refreshedCount: 1, failedCount: 1, failedTargets: [{ code: "INVALID_PROVIDER_DATA", assetId }], retryCommandId: request.metadata.commandId } });
    recovered = true;
    await expect(application(memory, quotes).refreshMarketValues(request)).resolves.toMatchObject({ kind: "success", value: { refreshedCount: 1, failedCount: 0 } });
    expect(quotes.calls.get("005930")).toBe(1);
    expect(quotes.calls.get("000660")).toBe(2);
    expect(memory.document(`households/house-1/assets/${assetId}`)?.currentBalance).toBe(2000);
    await application(memory, quotes).refreshMarketValues(request);
    expect(quotes.calls.get("000660")).toBe(2);
  });

  it("advances the aggregate version for every accepted asset update command", async () => {
    const memory = new InMemoryFirestore();
    const runtime = application(memory);
    const created = await runtime.createAsset({
      metadata: command(1, "portfolio.create-asset.v1"),
      asset: {
        name: "Savings",
        type: "savings",
        subType: "deposit",
        ownerRef: { kind: "household" },
        currency: "KRW",
        currentBalance: 1_000_000,
        memo: "",
        order: 0,
        isActive: true,
      },
    });
    expect(created.kind).toBe("success");
    if (created.kind !== "success") return;
    const assetId = created.value.assetId as string;

    await expect(
      runtime.updateAsset({
        metadata: command(2, "portfolio.update-asset.v1"),
        assetId,
        expectedVersion: 1,
        changes: { memo: "" },
      }),
    ).resolves.toMatchObject({ kind: "success", value: { confirmation: { schemaVersion: 1 } } });

    expect(memory.document(`households/house-1/assets/${assetId}`)).toMatchObject({
      aggregateVersion: 2,
      memo: "",
    });
    expect(memory.has(`assets/${assetId}`)).toBe(false);
  });

  it("uses independent 30-second single-flight leases for household and asset scopes", async () => {
    const memory = new InMemoryFirestore();
    const store = new FirebasePortfolioRuntimeStore(
      memory as unknown as firestore.Firestore,
    );
    const first = command(1, "portfolio.refresh-market-values.v1");
    const competing = {
      ...command(2, "portfolio.refresh-market-values.v1"),
      occurredAt: "2026-07-21T01:00:10.000Z",
    };

    await expect(store.acquireRefreshLease(first, "asset:asset-1")).resolves.toEqual({
      kind: "acquired",
    });
    await expect(
      store.acquireRefreshLease(competing, "asset:asset-1"),
    ).resolves.toEqual({ kind: "busy" });
    await expect(
      store.acquireRefreshLease(competing, "asset:asset-2"),
    ).resolves.toEqual({ kind: "acquired" });
    await expect(
      store.acquireRefreshLease(
        { ...competing, commandId: "command-household" },
        "household",
      ),
    ).resolves.toEqual({ kind: "acquired" });

    expect(memory.paths("households/house-1/operationLocks/").filter(path => !path.includes("cooldown"))).toHaveLength(3);
    await store.releaseRefreshLease(first, "asset:asset-1");
    await store.releaseRefreshLease(competing, "asset:asset-2");
    await store.releaseRefreshLease(
      { ...competing, commandId: "command-household" },
      "household",
    );
    expect(memory.paths("households/house-1/operationLocks/").filter(path => !path.includes("cooldown"))).toHaveLength(0);
  });

  it("treats an overlapping market refresh as a successful no-op without reading state or calling providers", async () => {
    const memory = new InMemoryFirestore();
    const store = new FirebasePortfolioRuntimeStore(
      memory as unknown as firestore.Firestore,
    );
    const running = command(1, "portfolio.refresh-market-values.v1");
    const overlapping = {
      ...command(2, "portfolio.refresh-market-values.v1"),
      occurredAt: "2026-07-21T01:00:10.000Z",
    };
    const quotes = new FixedMarketQuotes(() => ({
      kind: "success",
      quote: {
        priceInWon: 1,
        observedAt: "2026-07-21T01:00:10.000Z",
        provider: "must-not-run",
      },
    }));

    await expect(store.acquireRefreshLease(running, "household")).resolves.toEqual({
      kind: "acquired",
    });
    await expect(
      application(memory, quotes).refreshMarketValues({
        metadata: overlapping,
        assetClass: "all",
      }),
    ).resolves.toEqual({
      kind: "success",
      value: {
        refreshedCount: 0,
        targetCount: 0,
        retainedLastSuccessCount: 0,
        failedCount: 0,
        skippedReason: "MARKET_REFRESH_IN_PROGRESS",
      },
    });

    expect(quotes.calls.size).toBe(0);
    expect(memory.paths("households/house-1/operationLocks/").filter(path => !path.includes("cooldown"))).toHaveLength(1);
    await store.releaseRefreshLease(running, "household");
    expect(memory.paths("households/house-1/operationLocks/").filter(path => !path.includes("cooldown"))).toHaveLength(0);
  });

  it("creates only canonical assets with owner references, plans, receipts and outbox atomically", async () => {
    const memory = new InMemoryFirestore();
    memory.seed("households/house-1/assetOwnerProfiles/profile-child", {
      householdId: "house-1",
      displayName: "Child",
      lifecycleState: "active",
    });
    const runtime = application(memory);
    const input = {
      metadata: command(1, "portfolio.create-asset.v1"),
      asset: {
        name: "Child savings",
        type: "savings",
        subType: "installment",
        ownerRef: { kind: "profile", profileId: "profile-child" },
        currency: "KRW",
        currentBalance: 1_000_000,
        memo: "",
        order: 0,
        isActive: true,
        recurringContributionAmount: 100_000,
        recurringContributionDay: 25,
      },
    } as const;

    const first = await runtime.createAsset(input);
    const replay = await runtime.createAsset(input);

    expect(first).toEqual(replay);
    expect(first.kind).toBe("success");
    if (first.kind !== "success") return;
    const assetId = first.value.assetId as string;
    expect(memory.document(`households/house-1/assets/${assetId}`)).toMatchObject({
      householdId: "house-1",
      name: "Child savings",
      type: "savings",
      subType: "installment",
      ownerRef: { kind: "profile", profileId: "profile-child" },
      currentBalance: 1_000_000,
      lifecycleState: "active",
      aggregateVersion: 1,
      automation: { recurringContributionAmount: 100_000, recurringContributionDay: 25 },
    });
    expect(memory.has(`assets/${assetId}`)).toBe(false);
    const planId = `${assetId}_savings-contribution`;
    expect(
      memory.document(`households/house-1/assetAutomationPlans/${planId}`),
    ).toMatchObject({
      assetId,
      operation: "savings-contribution",
      kind: "savings-deposit",
      status: "active",
      amountInWon: 100_000,
      configuredDay: 25,
      currentRevision: 1,
    });
    expect(
      memory.has(
        `households/house-1/assetAutomationPlanRevisions/${planId}_1`,
      ),
    ).toBe(true);
    expect(memory.paths("commandReceipts/portfolio/receipts/")).toHaveLength(1);
    expect(memory.paths("outboxEvents/")).toHaveLength(1);
  });

  it("preserves an overdue automation checkpoint when its configuration changes", async () => {
    const memory = new InMemoryFirestore();
    const runtime = application(memory);
    const created = await runtime.createAsset({
      metadata: {
        ...command(1, "portfolio.create-asset.v1"),
        occurredAt: "2026-07-01T03:00:00.000Z",
      },
      asset: {
        name: "Recurring savings",
        type: "savings",
        subType: "installment",
        ownerRef: { kind: "household" },
        currency: "KRW",
        currentBalance: 1_000_000,
        memo: "",
        order: 0,
        isActive: true,
        recurringContributionAmount: 100_000,
        recurringContributionDay: 18,
      },
    });
    expect(created.kind).toBe("success");
    if (created.kind !== "success") return;
    const assetId = created.value.assetId as string;
    const planId = `${assetId}_savings-contribution`;

    expect(
      await runtime.updateAsset({
        metadata: {
          ...command(2, "portfolio.update-asset.v1"),
          occurredAt: "2026-07-20T03:00:00.000Z",
        },
        assetId,
        expectedVersion: 1,
        changes: {
          recurringContributionAmount: 200_000,
          recurringContributionDay: 25,
        },
      }),
    ).toMatchObject({ kind: "success", value: { confirmation: { schemaVersion: 1 } } });
    expect(
      memory.document(`households/house-1/assetAutomationPlans/${planId}`),
    ).toMatchObject({
      nextDueDate: "2026-07-18",
      amountInWon: 200_000,
      configuredDay: 25,
      currentRevision: 2,
    });
    expect(
      memory.document(
        `households/house-1/assetAutomationPlanRevisions/${planId}_2`,
      ),
    ).toMatchObject({
      effectiveFrom: "2026-07-20T03:00:00.000Z",
      amountInWon: 200_000,
      configuredDay: 25,
    });

    expect(
      await runtime.updateAsset({
        metadata: {
          ...command(3, "portfolio.update-asset.v1"),
          occurredAt: "2026-07-21T03:00:00.000Z",
        },
        assetId,
        expectedVersion: 2,
        changes: { memo: "unrelated change" },
      }),
    ).toMatchObject({ kind: "success", value: { confirmation: { schemaVersion: 1 } } });
    expect(
      memory.document(`households/house-1/assetAutomationPlans/${planId}`),
    ).toMatchObject({ nextDueDate: "2026-07-18", currentRevision: 2 });
    expect(
      memory.paths("households/house-1/assetAutomationPlanRevisions/"),
    ).toHaveLength(2);
  });

  it("[T-FUND-001] C-e를 추가하고 가격 단위 없는 기존 보유분을 수정해도 1,000좌당 기준가를 적용한다", async () => {
    const memory = new InMemoryFirestore();
    const runtime = application(memory);
    const assetId = await createStockAsset(memory);
    const added = await runtime.addPosition({
      metadata: command(2, "portfolio.add-position.v1"), assetId, positionKind: "stock",
      position: { stockCode: "EW001", stockName: "국민성장펀드", instrumentType: "fund", market: "KOFIA_FUND",
        quantity: 30_000_000, avgPrice: 1000, currentPrice: 1001.19 },
    });
    if (added.kind !== "success") throw new Error(added.code);
    const assetPath = `households/house-1/assets/${assetId}`;
    expect(memory.document(assetPath)).toMatchObject({ currentBalance: 30_035_700, costBasis: 30_000_000 });
    const positionId = String(added.value.positionId);
    const positionPath = `${assetPath}/positions/${positionId}`;
    const legacy = { ...memory.document(positionPath) };
    delete legacy.priceScale;
    memory.seed(positionPath, legacy);
    await expect(runtime.updatePosition({
      metadata: command(3, "portfolio.update-position.v1"), assetId, positionKind: "stock", positionId,
      expectedVersion: 1, changes: { quantity: 10_000_000 },
    })).resolves.toMatchObject({ kind: "success" });
    expect(memory.document(assetPath)).toMatchObject({ currentBalance: 10_011_900, costBasis: 10_000_000 });
  });

  it("requires an explicit external stock market and never infers it from a code or holding type", async () => {
    const memory = new InMemoryFirestore();
    const runtime = application(memory);
    const assetId = await createStockAsset(memory);

    const rejected = await runtime.addPosition({
      metadata: command(2, "portfolio.add-position.v1"),
      assetId,
      positionKind: "stock",
      position: {
        assetId,
        holdingType: "stock",
        stockCode: "US:AAPL",
        stockName: "Apple",
        quantity: 2,
        avgPrice: 1_000,
        currentPrice: 1_500,
      },
    });

    expect(rejected).toEqual({
      kind: "error",
      code: "INSTRUMENT_MARKET_REQUIRED",
    });
    expect(memory.paths("stock_holdings/")).toHaveLength(0);
    expect(
      memory.paths(`households/house-1/assets/${assetId}/positions/`),
    ).toHaveLength(0);

    const accepted = await runtime.addPosition({
      metadata: command(3, "portfolio.add-position.v1"),
      assetId,
      positionKind: "stock",
      position: {
        assetId,
        holdingType: "stock",
        stockCode: "US:AAPL",
        stockName: "Apple",
        market: "US",
        exchange: "NASDAQ",
        currency: "USD",
        quantity: 2,
        avgPrice: 1_000,
        currentPrice: 1_500,
      },
    });

    expect(accepted.kind).toBe("success");
    if (accepted.kind !== "success") return;
    const positionId = accepted.value.positionId as string;
    expect(
      memory.document(
        `households/house-1/assets/${assetId}/positions/${positionId}`,
      ),
    ).toMatchObject({
      assetId,
      positionKind: "stock",
      instrumentCode: "US:AAPL",
      market: "US",
      exchange: "NASDAQ",
      currency: "USD",
      quantity: 2,
      averagePriceInWon: 1_000,
      lifecycleState: "active",
      aggregateVersion: 1,
    });
    expect(memory.document(`households/house-1/assets/${assetId}/positions/${positionId}`)).toMatchObject({
      assetId,
      instrumentCode: "US:AAPL",
      market: "US",
      currency: "USD",
      lastQuote: { priceInWon: 1_500 },
    });
    expect(
      memory.paths(`households/house-1/assets/${assetId}/positionHistory/`),
    ).toHaveLength(1);
    expect(memory.document(`households/house-1/assets/${assetId}`)).toMatchObject({
      currentBalance: 3_000,
      costBasis: 2_000,
      aggregateVersion: 2,
    });
  });

  it("rejects stale writes and preserves positions, history, dividends and automation plans on logical asset deletion", async () => {
    const memory = new InMemoryFirestore();
    const runtime = application(memory);
    const assetId = await createStockAsset(memory);
    const added = await runtime.addPosition({
      metadata: command(2, "portfolio.add-position.v1"),
      assetId,
      positionKind: "stock",
      position: {
        assetId,
        holdingType: "stock",
        stockCode: "005930",
        stockName: "Samsung Electronics",
        market: "KRX",
        exchange: "KOSPI",
        currency: "KRW",
        quantity: 10,
        avgPrice: 70_000,
        currentPrice: 80_000,
      },
    });
    expect(added.kind).toBe("success");
    if (added.kind !== "success") return;
    const positionId = added.value.positionId as string;
    memory.seed("households/house-1/dividendEvents/dividend-1", {
      householdId: "house-1",
      assetId,
      positionId,
      status: "paid",
      amountInWon: 5_000,
    });

    const stale = await runtime.updateAsset({
      metadata: command(3, "portfolio.update-asset.v1"),
      assetId,
      expectedVersion: 1,
      changes: { name: "Must not win" },
    });
    expect(stale).toEqual({ kind: "error", code: "ASSET_VERSION_MISMATCH" });
    expect(memory.document(`households/house-1/assets/${assetId}`)).toMatchObject({
      name: "Investment account",
      aggregateVersion: 2,
    });

    expect(
      await runtime.deleteAsset({
        metadata: command(4, "portfolio.delete-asset.v1"),
        assetId,
        expectedVersion: 2,
      }),
    ).toMatchObject({ kind: "success", value: { confirmation: { schemaVersion: 1 } } });
    expect(memory.document(`households/house-1/assets/${assetId}`)).toMatchObject({
      lifecycleState: "deleted",
      aggregateVersion: 3,
    });
    expect(memory.has(`assets/${assetId}`)).toBe(false);
    expect(
      memory.document(
        `households/house-1/assets/${assetId}/positions/${positionId}`,
      ),
    ).toMatchObject({ lifecycleState: "active", quantity: 10 });
    expect(memory.has(`stock_holdings/${positionId}`)).toBe(false);
    expect(
      memory.paths(`households/house-1/assets/${assetId}/positionHistory/`),
    ).toHaveLength(1);
    expect(
      memory.document("households/house-1/dividendEvents/dividend-1"),
    ).toMatchObject({ status: "paid", amountInWon: 5_000 });

    const savings = await runtime.createAsset({
      metadata: command(5, "portfolio.create-asset.v1"),
      asset: {
        name: "Recurring savings",
        type: "savings",
        subType: "installment",
        ownerRef: { kind: "household" },
        currency: "KRW",
        currentBalance: 0,
        memo: "",
        order: 1,
        isActive: true,
        recurringContributionAmount: 100_000,
        recurringContributionDay: 18,
      },
    });
    expect(savings.kind).toBe("success");
    if (savings.kind !== "success") return;
    const savingsId = savings.value.assetId as string;
    const planId = `${savingsId}_savings-contribution`;
    expect(
      await runtime.deleteAsset({
        metadata: command(6, "portfolio.delete-asset.v1"),
        assetId: savingsId,
        expectedVersion: 1,
      }),
    ).toMatchObject({ kind: "success", value: { confirmation: { schemaVersion: 1 } } });
    expect(
      memory.document(`households/house-1/assetAutomationPlans/${planId}`),
    ).toMatchObject({ assetId: savingsId, status: "active" });
    expect(
      memory.has(
        `households/house-1/assetAutomationPlanRevisions/${planId}_1`,
      ),
    ).toBe(true);
  });

  it("logically deletes a position while preserving its snapshots and dividend history", async () => {
    const memory = new InMemoryFirestore();
    const runtime = application(memory);
    const assetId = await createStockAsset(memory);
    const added = await runtime.addPosition({
      metadata: command(2, "portfolio.add-position.v1"),
      assetId,
      positionKind: "stock",
      position: {
        assetId,
        holdingType: "stock",
        stockCode: "005930",
        stockName: "Samsung Electronics",
        market: "KRX",
        quantity: 10,
        avgPrice: 70_000,
        currentPrice: 80_000,
      },
    });
    expect(added.kind).toBe("success");
    if (added.kind !== "success") return;
    const positionId = added.value.positionId as string;
    memory.seed("households/house-1/dividendEvents/dividend-1", {
      householdId: "house-1",
      assetId,
      positionId,
      status: "paid",
    });

    expect(
      await runtime.updatePosition({
        metadata: command(3, "portfolio.update-position.v1"),
        assetId,
        positionId,
        positionKind: "stock",
        expectedVersion: 1,
        changes: { quantity: 12 },
      }),
    ).toMatchObject({ kind: "success", value: { confirmation: { schemaVersion: 1 } } });
    expect(
      await runtime.deletePosition({
        metadata: command(4, "portfolio.delete-position.v1"),
        assetId,
        positionId,
        positionKind: "stock",
        expectedVersion: 2,
      }),
    ).toMatchObject({ kind: "success", value: { confirmation: { schemaVersion: 1 } } });

    expect(
      memory.document(
        `households/house-1/assets/${assetId}/positions/${positionId}`,
      ),
    ).toMatchObject({
      lifecycleState: "deleted",
      quantity: 12,
      aggregateVersion: 3,
    });
    expect(memory.has(`stock_holdings/${positionId}`)).toBe(false);
    expect(
      memory.paths(`households/house-1/assets/${assetId}/positionHistory/`),
    ).toHaveLength(3);
    expect(
      memory.document("households/house-1/dividendEvents/dividend-1"),
    ).toMatchObject({ status: "paid", positionId });
    expect(memory.document(`households/house-1/assets/${assetId}`)).toMatchObject({
      currentBalance: 0,
      costBasis: 0,
    });
  });

  it.each([
    { code: "000660", price: 1_000 },
    { code: "005930", price: 90_000 },
  ])("[HOLD-001] 구형 현재가는 같은 종목에만 남고 $code 수량을 다시 바꿔도 평가 기준이 유지된다", async ({ code, price }) => {
    const memory = new InMemoryFirestore();
    const assetId = await createStockAsset(memory);
    const path = `households/house-1/assets/${assetId}`;
    const positionPath = `${path}/positions/legacy`;
    memory.seed(positionPath, {
      householdId: "house-1", assetId, positionKind: "stock", instrumentType: "stock", market: "KRX",
      instrumentCode: "005930", instrumentName: "삼성전자", quantity: 1, averagePriceInWon: 500,
      currentPrice: 90_000, lifecycleState: "active", aggregateVersion: 1,
    });

    const position = { assetId, positionKind: "stock" as const, positionId: "legacy" };
    await expect(application(memory).updatePosition({
      ...position, metadata: command(2, "portfolio.update-position.v1"), expectedVersion: 1,
      changes: { stockCode: code, avgPrice: 1_000 },
    })).resolves.toMatchObject({ kind: "success" });
    expect(memory.document(path)?.currentBalance).toBe(price);

    await expect(application(memory).updatePosition({
      ...position, metadata: command(3, "portfolio.update-position.v1"), expectedVersion: 2,
      changes: { quantity: 3 },
    })).resolves.toMatchObject({ kind: "success" });
    expect(memory.document(path)?.currentBalance).toBe(3 * price);
    expect(memory.document(positionPath)).not.toHaveProperty("currentPrice");
  });

  it("[HOLD-001] 미국 종목을 교체하면서 새 원화 시세를 주면 이전 달러 가격과 환율 출처가 섞이지 않는다", async () => {
    const memory = new InMemoryFirestore();
    const assetId = await createStockAsset(memory);
    const path = `households/house-1/assets/${assetId}/positions/us`;
    memory.seed(path, {
      householdId: "house-1", assetId, positionKind: "stock", instrumentType: "stock",
      instrumentCode: "US:AAPL", instrumentName: "Apple", market: "US", exchange: "NASDAQ",
      currency: "USD", quantity: 1, averagePriceInWon: 100_000, lifecycleState: "active",
      aggregateVersion: 1, lastQuote: {
        priceInWon: 140_000, provider: "market", observedAt: "2026-07-01T00:00:00.000Z",
        sourcePrice: 100, sourceCurrency: "USD", exchangeRateDate: "2026-07-01",
        exchangeRateProvider: "frankfurter-v2",
      },
    });
    await expect(application(memory).updatePosition({
      metadata: command(2, "portfolio.update-position.v1"), assetId, positionId: "us",
      positionKind: "stock", expectedVersion: 1,
      changes: { stockCode: "US:MSFT", stockName: "Microsoft", currentPrice: 200_000 },
    })).resolves.toMatchObject({ kind: "success" });
    const quote = memory.document(path)?.lastQuote;
    expect(quote).toMatchObject({ priceInWon: 200_000, provider: "client-observed" });
    expect(quote).not.toHaveProperty("sourcePrice");
    expect(quote).not.toHaveProperty("sourceCurrency");
    expect(quote).not.toHaveProperty("exchangeRateDate");
    expect(quote).not.toHaveProperty("exchangeRateProvider");
  });

  it("[T-HOLD-001][HOLD-001] updates a migrated cash position with a stable generated instrument code", async () => {
    const memory = new InMemoryFirestore();
    const assetId = await createStockAsset(memory);
    memory.seed(`households/house-1/assets/${assetId}/positions/legacy-cash-1`, {
      householdId: "house-1",
      assetId,
      holdingType: "cash",
      positionKind: "stock",
      instrumentCode: "LEGACY:CASH:LEGACY-CASH-1",
      instrumentName: "예수금",
      instrumentType: "cash",
      lifecycleState: "active",
      quantity: 1,
      lastQuote: { priceInWon: 1_000_000, observedAt: "2026-07-01T00:00:00.000Z", provider: "migration" },
      aggregateVersion: 3,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-07-01T00:00:00.000Z",
    });

    expect(
      await application(memory).updatePosition({
        metadata: command(2, "portfolio.update-position.v1"),
        assetId,
        positionId: "legacy-cash-1",
        positionKind: "stock",
        expectedVersion: 3,
        changes: {
          stockName: "예수금",
          quantity: 1,
          currentPrice: 1_500_000,
        },
      }),
    ).toMatchObject({ kind: "success", value: { confirmation: { schemaVersion: 1 } } });

    expect(memory.has("stock_holdings/legacy-cash-1")).toBe(false);
    expect(
      memory.document(
        `households/house-1/assets/${assetId}/positions/legacy-cash-1`,
      ),
    ).toMatchObject({
      instrumentCode: "LEGACY:CASH:LEGACY-CASH-1",
      instrumentType: "cash",
      lastQuote: { priceInWon: 1_500_000 },
      aggregateVersion: 4,
    });
    expect(memory.document(`households/house-1/assets/${assetId}`)).toMatchObject({
      currentBalance: 1_500_000,
      aggregateVersion: 2,
    });
  });

  it("refreshes every supported active target and retains the last successful quote when a provider fails", async () => {
    const memory = new InMemoryFirestore();
    const assetId = await createStockAsset(memory);
    const setup = application(memory);
    const first = await setup.addPosition({
      metadata: command(2, "portfolio.add-position.v1"),
      assetId,
      positionKind: "stock",
      position: {
        assetId,
        holdingType: "stock",
        stockCode: "US:AAPL",
        stockName: "Apple",
        market: "US",
        quantity: 1,
        avgPrice: 90,
        currentPrice: 100,
      },
    });
    const second = await setup.addPosition({
      metadata: command(3, "portfolio.add-position.v1"),
      assetId,
      positionKind: "stock",
      position: {
        assetId,
        holdingType: "stock",
        stockCode: "005930",
        stockName: "Samsung Electronics",
        market: "KRX",
        quantity: 1,
        avgPrice: 150,
        currentPrice: 200,
      },
    });
    expect(first.kind).toBe("success");
    expect(second.kind).toBe("success");
    if (first.kind !== "success" || second.kind !== "success") return;
    const firstId = first.value.positionId as string;
    const secondId = second.value.positionId as string;
    const quotes = new FixedMarketQuotes((target) =>
      target.instrumentCode === "005930"
        ? {
            kind: "success",
            quote: {
              priceInWon: 500,
              observedAt: "2026-07-21T08:00:00.000Z",
              provider: "contract-provider",
            },
            quoteAsOf: "2026-07-21",
          }
        : {
            kind: "failure",
            code: "MARKET_UNAVAILABLE",
            retryable: true,
          },
    );
    const runtime = application(memory, quotes);

    expect(
      await runtime.refreshMarketValues({
        metadata: command(4, "portfolio.refresh-market-values.v1"),
        assetClass: "all",
      }),
    ).toEqual({
      kind: "success",
      value: {
        refreshedCount: 1,
        targetCount: 2,
        retainedLastSuccessCount: 1,
        failedCount: 0,
      },
    });
    expect(quotes.calls.get("US:AAPL")).toBe(3);
    expect(quotes.calls.get("005930")).toBe(1);
    expect(memory.document(`households/house-1/assets/${assetId}/positions/${firstId}`)).toMatchObject({
      lastQuote: { priceInWon: 100 },
    });
    expect(memory.document(`households/house-1/assets/${assetId}/positions/${secondId}`)).toMatchObject({
      lastQuote: { priceInWon: 500 },
      quoteAsOf: "2026-07-21",
    });
    expect(memory.document(`households/house-1/assets/${assetId}`)).toMatchObject({
      currentBalance: 600,
    });
    expect(
      memory.paths(`households/house-1/assets/${assetId}/positionHistory/`),
    ).toHaveLength(2);
    expect(
      memory.has("households/house-1/operationLocks/market-refresh"),
    ).toBe(false);

    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31_000);
    const allUnavailable = new FixedMarketQuotes(() => ({
      kind: "failure",
      code: "MARKET_UNAVAILABLE",
      retryable: true,
    }));
    expect(
      await application(memory, allUnavailable).refreshMarketValues({
        metadata: command(5, "portfolio.refresh-market-values.v1"),
        assetClass: "all",
      }),
    ).toEqual({
      kind: "success",
      value: {
        refreshedCount: 0,
        targetCount: 2,
        retainedLastSuccessCount: 2,
        failedCount: 0,
      },
    });
    expect(memory.document(`households/house-1/assets/${assetId}/positions/${firstId}`)).toMatchObject({
      lastQuote: { priceInWon: 100 },
    });
    expect(memory.document(`households/house-1/assets/${assetId}/positions/${secondId}`)).toMatchObject({
      lastQuote: { priceInWon: 500 },
    });
  });

  it("scopes manual refreshes and provider health runs to the selected asset", async () => {
    const memory = new InMemoryFirestore();
    const firstAssetId = await createStockAsset(memory, 1);
    const secondAssetId = await createStockAsset(memory, 2);
    const setup = application(memory);
    const first = await setup.addPosition({
      metadata: command(3, "portfolio.add-position.v1"),
      assetId: firstAssetId,
      positionKind: "stock",
      position: {
        assetId: firstAssetId,
        holdingType: "stock",
        stockCode: "005930",
        stockName: "Samsung Electronics",
        market: "KRX",
        quantity: 1,
        avgPrice: 100,
        currentPrice: 100,
      },
    });
    const second = await setup.addPosition({
      metadata: command(4, "portfolio.add-position.v1"),
      assetId: secondAssetId,
      positionKind: "stock",
      position: {
        assetId: secondAssetId,
        holdingType: "stock",
        stockCode: "005930",
        stockName: "Same code in US market",
        market: "US",
        quantity: 1,
        avgPrice: 200,
        currentPrice: 200,
      },
    });
    expect(first.kind).toBe("success");
    expect(second.kind).toBe("success");
    if (first.kind !== "success" || second.kind !== "success") return;
    const quotes = new FixedMarketQuotes(() => ({
      kind: "success",
      quote: {
        priceInWon: 999,
        observedAt: "2026-07-21T09:00:00.000Z",
        provider: "naver-domestic",
      },
    }));
    const observations: PortfolioProviderRunObservation[] = [];
    const providerHealth: PortfolioProviderHealthPort = {
      async recordRun(observation) {
        observations.push(observation);
      },
    };

    expect(
      await application(memory, quotes, providerHealth).refreshMarketValues({
        metadata: command(5, "portfolio.refresh-market-values.v1"),
        assetClass: "stock",
        assetId: firstAssetId,
      }),
    ).toEqual({
      kind: "success",
      value: {
        refreshedCount: 1,
        targetCount: 1,
        retainedLastSuccessCount: 0,
        failedCount: 0,
      },
    });

    expect([...quotes.calls.keys()]).toEqual(["005930"]);
    expect(
      memory.document(`households/house-1/assets/${firstAssetId}/positions/${first.value.positionId as string}`),
    ).toMatchObject({ lastQuote: { priceInWon: 999 } });
    expect(
      memory.document(`households/house-1/assets/${secondAssetId}/positions/${second.value.positionId as string}`),
    ).toMatchObject({ lastQuote: { priceInWon: 200 } });
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      provider: "naver-domestic",
      operation: "market-quote",
      expectedData: true,
      finalResult: { kind: "SUCCESS" },
    });
    expect(memory.paths("households/house-1/operationLocks/").filter(path => !path.includes("cooldown"))).toHaveLength(0);

    const routedMarkets: PortfolioMarketTarget["market"][] = [];
    const marketAwareQuotes: PortfolioMarketQuotePort = {
      async getQuote(target) {
        routedMarkets.push(target.market);
        return {
          kind: "success",
          quote: {
            priceInWon: target.market === "KRX" ? 111 : 222,
            observedAt: "2026-07-21T09:01:00.000Z",
            provider: target.market === "KRX" ? "naver-domestic" : "nasdaq-us+frankfurter-v2",
          },
        };
      },
    };
    expect(
      await application(memory, marketAwareQuotes).refreshMarketValues({
        metadata: command(6, "portfolio.refresh-market-values.v1"),
        assetClass: "stock",
      }),
    ).toEqual({
      kind: "success",
      value: {
        refreshedCount: 2,
        targetCount: 2,
        retainedLastSuccessCount: 0,
        failedCount: 0,
      },
    });
    expect(routedMarkets.sort()).toEqual(["KRX", "US"]);
  });
});
