import { deleteApp, initializeApp, type App } from "firebase-admin/app";
import { FieldValue, getFirestore, type Firestore } from "firebase-admin/firestore";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FirebasePortfolioRuntimeStore } from "../../../src/adapters/firebase/portfolio/firebasePortfolioRuntimeStore";
import { FirebasePortfolioProviderHealthStore } from "../../../src/adapters/firebase/portfolio/firebasePortfolioProviderHealthStore";
import { privacyFirestore } from "../../../src/adapters/firebase/privacy/householdPrivacy";
import { createPortfolioRuntimeApplication } from "../../../src/contexts/portfolio/core/application/portfolioRuntimeApplication";
import type { PortfolioCommandMetadata, PortfolioMarketQuotePort } from "../../../src/contexts/portfolio/core/application/ports/out/portfolioRuntimeStorePort";

const projectId = "demo-portfolio-market-refresh";
const suite = process.env.FIRESTORE_EMULATOR_HOST ? describe : describe.skip;
const accountPath = "households/house/assets/account";
const occurredAt = "2026-10-29T07:00:00.000Z";
const quote = { kind: "success", quote: { priceInWon: 500, provider: "naver-domestic", observedAt: occurredAt } } as const;
let app: App;
let db: Firestore;

function metadata(commandId: string, principalUid = "uid"): PortfolioCommandMetadata {
  return { householdId: "house", principalUid, actorMemberId: principalUid, commandId, idempotencyKey: commandId,
    commandName: "portfolio.refresh-market-values.v1", payloadFingerprint: commandId, occurredAt };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function seedAccount(db: Firestore) {
  const batch = db.batch();
  batch.set(db.doc(accountPath), { householdId: "house", type: "stock", name: "주식 계좌", currency: "KRW",
    ownerRef: { kind: "profile", profileId: "owner" }, currentBalance: 360, costBasis: 360, memo: "보존할 메모", lifecycleState: "active", aggregateVersion: 1 });
  batch.set(db.doc("households/house/assetOwnerProfiles/owner"), { displayName: "명의자", lifecycleState: "active" });
  for (const [id, instrumentType, quantity, price, market] of [
    ["stock", "stock", 2, 100, "KRX"], ["cash", "cash", 1, 100, "UNRESOLVED"], ["manual", "manual", 3, 20, "UNRESOLVED"],
  ] as const) {
    batch.set(db.doc(`${accountPath}/positions/${id}`), { householdId: "house", assetId: "account", positionKind: "stock",
      instrumentType, holdingType: instrumentType, instrumentCode: id === "stock" ? "005930" : `MANUAL:${id}`,
      instrumentName: id, market, quantity, averagePriceInWon: price, priceScale: 1,
      lastQuote: { priceInWon: price, provider: "client-observed", observedAt: occurredAt }, lifecycleState: "active", aggregateVersion: 1 });
  }
  for (const [id, type, lifecycleState, currentBalance] of [
    ["savings", "savings", "active", 12345], ["deleted", "stock", "deleted", 67890], ["purging", "crypto", "purging", 23456],
  ] as const) {
    batch.set(db.doc(`households/house/assets/${id}`), { householdId: "house", type, name: id, currency: "KRW",
      ownerRef: { kind: "household" }, lifecycleState, currentBalance, memo: "갱신 대상 아님", aggregateVersion: 1 });
  }
  await batch.commit();
}

suite("자산 시세 갱신의 실제 Firestore 저장 경계", () => {
  beforeAll(() => { app = initializeApp({ projectId }, projectId); db = getFirestore(app); });
  beforeEach(async () => {
    const response = await fetch(`http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${projectId}/databases/(default)/documents`, { method: "DELETE" });
    if (!response.ok) throw new Error("EMULATOR_RESET_FAILED");
    await seedAccount(db);
  });
  afterAll(async () => { if (app) await deleteApp(app); });

  it("[HOLD-003][HOLD-004][JOB-AST-001] 주식 시세와 같은 계좌의 현금·수동 평가액을 함께 보존하고 비대상 자산은 변경하지 않는다", async () => {
    const getQuote = vi.fn<PortfolioMarketQuotePort["getQuote"]>(async () => quote);
    const runtime = createPortfolioRuntimeApplication({ store: new FirebasePortfolioRuntimeStore(db), marketQuotes: { getQuote } });
    const untouchedPaths = ["savings", "deleted", "purging"].map(id => `households/house/assets/${id}`)
      .concat([`${accountPath}/positions/cash`, `${accountPath}/positions/manual`]);
    const before = await db.getAll(...untouchedPaths.map(path => db.doc(path)));
    const request = { metadata: metadata("mixed"), assetClass: "all" as const };
    const result = await runtime.refreshMarketValues(request);
    expect(result).toMatchObject({ kind: "success", value: { refreshedCount: 1, targetCount: 1, failedCount: 0 } });
    expect(getQuote).toHaveBeenCalledTimes(1);
    expect((await db.doc(accountPath).get()).data()).toMatchObject({ currentBalance: 1160, costBasis: 360, aggregateVersion: 2,
      ownerRef: { kind: "profile", profileId: "owner" }, memo: "보존할 메모" });
    expect((await db.doc(`${accountPath}/positions/stock`).get()).data()).toMatchObject({ quantity: 2, aggregateVersion: 2, lastQuote: quote.quote });
    const after = await db.getAll(...untouchedPaths.map(path => db.doc(path)));
    expect(after.map(document => document.data())).toEqual(before.map(document => document.data()));
    expect(after.map(document => document.updateTime?.toMillis())).toEqual(before.map(document => document.updateTime?.toMillis()));
    expect((await db.collection(`${accountPath}/positionHistory`).get()).empty).toBe(true);
    const events = await db.collection("outboxEvents").get();
    expect(events.docs.map(document => document.data().eventType).sort()).toEqual(["AssetValuationChanged", "PositionQuoteRefreshed"]);
    expect(await runtime.refreshMarketValues(request)).toEqual(result);
    expect(getQuote).toHaveBeenCalledTimes(1);
    expect((await db.collection("outboxEvents").get()).size).toBe(2);
  });

  it("시세만 바뀌면 주식·실물금 수량과 평단가 암호문을 유지하고 거래·삭제 때만 수량 이력을 남긴다", async () => {
    await db.doc("households/house").set({ encryptionVersion: 1, encryptedHouseholdKey: "fixture" });
    const secured = privacyFirestore(db, { wrap: async () => "fixture", unwrap: async () => Buffer.alloc(32, 1) });
    await seedAccount(secured);
    const stock = `${accountPath}/positions/stock`;
    const gold = "households/house/assets/gold";
    await secured.doc(gold).set({
      type: "gold", subType: "physical", householdId: "house", quantity: 2.5, name: "실물금",
      currentBalance: 250, ownerRef: { kind: "household" }, lifecycleState: "active", aggregateVersion: 1,
    });
    const portfolio = createPortfolioRuntimeApplication({
      store: new FirebasePortfolioRuntimeStore(secured),
      marketQuotes: { async getQuote() { return { ...quote, quoteAsOf: "2026-10-29" }; } },
    });
    const fields = async () => (await db.getAll(db.doc(stock), db.doc(gold), db.doc(accountPath)))
      .map(doc => doc.get("privateFieldsV1"));
    const before = await fields();
    const request = { metadata: metadata("close"), assetClass: "all" as const };
    const result = await portfolio.refreshMarketValues(request);
    expect(result).toMatchObject({ kind: "success", value: { refreshedCount: 2 } });
    const after = await fields();
    for (const [index, unchanged] of [
      [0, ["quantity", "averagePriceInWon", "instrumentName"]], [1, ["quantity", "name"]], [2, ["costBasis", "memo"]],
    ] as const) {
      for (const name of unchanged) {
        expect(before[index][name]).toEqual(expect.any(String));
        expect(after[index][name]).toBe(before[index][name]);
      }
    }
    expect((await secured.doc(stock).get()).data()).toMatchObject({
      quantity: 2, averagePriceInWon: 100, aggregateVersion: 2, lastQuote: quote.quote, quoteAsOf: "2026-10-29",
    });
    expect((await secured.doc(gold).get()).data()).toMatchObject({ quantity: 2.5, currentBalance: 1250, aggregateVersion: 2 });
    expect((await secured.doc(accountPath).get()).get("currentBalance")).toBe(1160);
    expect(await portfolio.refreshMarketValues(request)).toEqual(result);
    expect(await fields()).toEqual(after);
    const quotes = await secured.collection("outboxEvents").where("eventType", "==", "PositionQuoteRefreshed").get();
    expect(quotes.size).toBe(1);
    const payload = quotes.docs[0].get("payload");
    expect(payload).toMatchObject({ operation: "quote-refreshed", positionId: "stock", evaluatedAmountInWon: 1000 });
    expect(payload).not.toHaveProperty("previousQuantity");
    expect(payload).not.toHaveProperty("currentQuantity");
    const raw = await db.doc(quotes.docs[0].ref.path).get();
    expect(raw.get("payload")).toBeUndefined();
    expect(raw.get("privateFieldsV1.payload")).toEqual(expect.any(String));
    // 별도 예약이 같은 가격을 받으면 버전은 전진하되 평가액·시세 암호문까지 재사용합니다.
    expect((await portfolio.refreshMarketValues({ ...request, metadata: metadata("close-next", "scheduler") })).kind).toBe("success");
    expect(await fields()).toEqual(after);
    const history = secured.collection(`${accountPath}/positionHistory`);
    expect((await history.get()).empty).toBe(true);
    const position = { assetId: "account", positionId: "stock", positionKind: "stock" as const };
    expect((await portfolio.updatePosition({
      ...position, metadata: { ...metadata("buy"), commandName: "portfolio.update-position.v1" },
      expectedVersion: 3, expectedAssetVersion: 3, changes: { quantity: 3 },
    })).kind).toBe("success");
    expect((await portfolio.deletePosition({
      ...position, metadata: { ...metadata("sell"), commandName: "portfolio.delete-position.v1" },
      expectedVersion: 4, expectedAssetVersion: 4,
    })).kind).toBe("success");
    const changes = await secured.collection("outboxEvents").where("eventType", "==", "PositionChanged").get();
    expect(changes.docs.map(doc => doc.get("payload"))).toEqual(expect.arrayContaining([
      expect.objectContaining({ previousQuantity: 2, currentQuantity: 3 }),
      expect.objectContaining({ previousQuantity: 3, currentQuantity: 0 }),
    ]));
    expect(changes.size).toBe(2);
    expect((await history.orderBy("sourceVersion").get()).docs.map(doc => doc.data())).toMatchObject([
      { quantity: 3, operation: "quantity-changed", sourceVersion: 4 },
      { quantity: 0, operation: "deleted", sourceVersion: 5 },
    ]);
  });

  it("보호 가구에서 남은 평문은 실값 그대로 암호화하고 누락 필드에 기본 수량을 쓰지 않는다", async () => {
    await db.doc("households/house").set({ encryptionVersion: 1, encryptedHouseholdKey: "fixture" });
    const secured = privacyFirestore(db, { wrap: async () => "fixture", unwrap: async () => Buffer.alloc(32, 1) });
    const stock = `${accountPath}/positions/stock`;
    await secured.doc(stock).update({ averagePriceInWon: 100 });
    const average = (await db.doc(stock).get()).get("privateFieldsV1.averagePriceInWon");
    expect(average).toEqual(expect.any(String));
    await db.doc(stock).update({ currentPrice: 100, lastQuote: FieldValue.delete() });
    await db.doc(accountPath).update({ costBasis: FieldValue.delete() });
    const portfolio = createPortfolioRuntimeApplication({
      store: new FirebasePortfolioRuntimeStore(secured), marketQuotes: { async getQuote() { return quote; } },
    });
    expect((await portfolio.refreshMarketValues({ metadata: metadata("migrate"), assetClass: "all" })).kind).toBe("success");
    const stored = (await db.doc(stock).get()).data()!;
    expect(stored).not.toHaveProperty("quantity");
    expect(stored).not.toHaveProperty("currentPrice");
    expect(stored.privateFieldsV1).toMatchObject({ quantity: expect.any(String), averagePriceInWon: average });
    expect((await secured.doc(stock).get()).data()).toMatchObject({ quantity: 2, lastQuote: quote.quote });
    expect((await secured.doc(accountPath).get()).data()).toMatchObject({ costBasis: 360, currentBalance: 1160 });
    const asset = (await db.doc(accountPath).get()).data()!;
    expect(asset).not.toHaveProperty("memo");
    expect(asset.privateFieldsV1).not.toHaveProperty("quantity");
    expect(asset.privateFieldsV1.memo).toEqual(expect.any(String));
  });

  it("평문 보정 원본의 가구가 경로와 다르면 시세와 보정, 이벤트를 모두 저장하지 않는다", async () => {
    await db.doc("households/house").set({ encryptionVersion: 1, encryptedHouseholdKey: "fixture" });
    await db.doc(accountPath).update({ householdId: "foreign" });
    const secured = privacyFirestore(db, { wrap: async () => "fixture", unwrap: async () => Buffer.alloc(32, 1) });
    const runtime = createPortfolioRuntimeApplication({
      store: new FirebasePortfolioRuntimeStore(secured), marketQuotes: { async getQuote() { return quote; } },
    });
    const refs = [db.doc(accountPath), db.doc(accountPath + "/positions/stock")];
    const before = (await db.getAll(...refs)).map(doc => doc.data());
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await runtime.refreshMarketValues({ metadata: metadata("wrong-owner"), assetClass: "all" });
      expect(result).toEqual({ kind: "error", code: "PORTFOLIO_UOW_FAILED", retryable: true });
      expect(log).toHaveBeenCalledWith("Portfolio transaction failed", expect.objectContaining({ message: "PRIVACY_HOUSEHOLD_MISMATCH" }));
    } finally {
      log.mockRestore();
    }
    expect((await db.getAll(...refs)).map(doc => doc.data())).toEqual(before);
    expect((await db.collection("outboxEvents").get()).empty).toBe(true);
    expect((await db.collection("commandReceipts/portfolio/receipts").get()).empty).toBe(true);
  });

  it("[HOLD-004] 외부 시세 대기 중 수량을 수정하면 확정된 사용자 수정과 그 평가액을 보존하고 시세 저장을 거절한다", async () => {
    const quoteStarted = deferred();
    const finishQuote = deferred();
    const runtime = createPortfolioRuntimeApplication({ store: new FirebasePortfolioRuntimeStore(db), marketQuotes: {
      async getQuote() { quoteStarted.resolve(); await finishQuote.promise; return quote; },
    } });
    const pending = runtime.refreshMarketValues({ metadata: metadata("conflict"), assetClass: "all" });
    let edited;
    let eventsAfterEdit;
    try {
      await quoteStarted.promise;
      edited = await runtime.updatePosition({ metadata: { ...metadata("edit"), commandName: "portfolio.update-position.v1" },
        assetId: "account", positionId: "stock", positionKind: "stock", expectedAssetVersion: 1, expectedVersion: 1, changes: { quantity: 3 } });
      expect(edited.kind).toBe("success");
      eventsAfterEdit = (await db.collection("outboxEvents").get()).size;
    } finally { finishQuote.resolve(); await pending; }
    await expect(pending).resolves.toEqual({ kind: "error", code: "VALUATION_VERSION_MISMATCH", retryable: true });
    expect((await db.doc(accountPath).get()).data()).toMatchObject({ currentBalance: 460, costBasis: 460, aggregateVersion: 2 });
    expect((await db.doc(`${accountPath}/positions/stock`).get()).data()).toMatchObject({ quantity: 3, aggregateVersion: 2,
      lastQuote: { priceInWon: 100, provider: "client-observed" } });
    expect((await db.collection("outboxEvents").get()).size).toBe(eventsAfterEdit);
  }, 20_000);

  it("[HOLD-003][JOB-AST-001] 유형 변경 뒤 남은 보유종목을 보존하며 다른 가구·잘못된 부모 경로의 문서는 합산하지 않는다", async () => {
    const getQuote = vi.fn<PortfolioMarketQuotePort["getQuote"]>(async () => quote);
    const runtime = createPortfolioRuntimeApplication({ store: new FirebasePortfolioRuntimeStore(db), marketQuotes: { getQuote } });
    await expect(runtime.updateAsset({ metadata: { ...metadata("change-type"), commandName: "portfolio.update-asset.v1" },
      assetId: "account", expectedVersion: 1, changes: { type: "savings", subType: "deposit" } })).resolves.toMatchObject({ kind: "success" });
    const otherPaths = [
      "households/foreign/assets/account/positions/foreign",
      "households/house/other/document/positions/unrelated",
      "households/house/assets/missing/positions/orphan",
      `${accountPath}/archive/old/positions/nested`,
    ];
    const sample = (await db.doc(`${accountPath}/positions/stock`).get()).data()!;
    const batch = db.batch();
    for (const path of otherPaths) batch.set(db.doc(path), { ...sample, householdId: "house", assetId: "account", quantity: 999 });
    await batch.commit();
    const before = await db.getAll(...otherPaths.map(path => db.doc(path)));
    await expect(runtime.refreshMarketValues({ metadata: metadata("type-preserved"), assetClass: "all" }))
      .resolves.toMatchObject({ kind: "success", value: { refreshedCount: 1, targetCount: 1, failedCount: 0 } });
    expect(getQuote).toHaveBeenCalledTimes(1);
    expect((await db.doc(accountPath).get()).data()).toMatchObject({ type: "savings", subType: "deposit", currentBalance: 1160,
      costBasis: 360, aggregateVersion: 3, ownerRef: { kind: "profile", profileId: "owner" } });
    expect((await db.getAll(...otherPaths.map(path => db.doc(path)))).map(document => document.data()))
      .toEqual(before.map(document => document.data()));
  });

  it("[JOB-AST-001][HOLD-004] 공급자 상태 기록이 기다리는 동안 실제 자산 저장은 끝나지만 두 작업 완료 전에는 갱신 잠금을 해제하지 않는다", async () => {
    const healthStarted = deferred();
    const finishHealth = deferred();
    const health = new FirebasePortfolioProviderHealthStore(db);
    const getQuote = vi.fn<PortfolioMarketQuotePort["getQuote"]>(async () => quote);
    const runtime = createPortfolioRuntimeApplication({ store: new FirebasePortfolioRuntimeStore(db), marketQuotes: { getQuote },
      providerHealth: { async recordRun(observation) { healthStarted.resolve(); await finishHealth.promise; await health.recordRun(observation); } } });
    let completed = false;
    const pending = runtime.refreshMarketValues({ metadata: metadata("parallel"), assetClass: "all" }).then(result => { completed = true; return result; });
    try {
      await healthStarted.promise;
      await expect.poll(async () => (await db.doc(accountPath).get()).data()?.currentBalance, { timeout: 10_000 }).toBe(1160);
      expect(completed).toBe(false);
      const locks = await db.collection("households/house/operationLocks").get();
      expect(locks.docs.filter(document => !document.id.includes("cooldown"))).toHaveLength(1);
      await expect(runtime.refreshMarketValues({ metadata: metadata("second", "other-member"), assetClass: "all" }))
        .resolves.toMatchObject({ kind: "success", value: { refreshedCount: 0, skippedReason: "MARKET_REFRESH_IN_PROGRESS" } });
      expect(getQuote).toHaveBeenCalledTimes(1);
    } finally { finishHealth.resolve(); await pending; }
    await expect(pending).resolves.toMatchObject({ kind: "success", value: { refreshedCount: 1, failedCount: 0 } });
    expect((await db.collection("operations/runtime/providerHealthReceipts").get()).size).toBe(1);
    expect((await db.collection("operations/runtime/providerHealth").get()).docs[0].data()).toMatchObject({ status: "healthy", lastResultKind: "SUCCESS" });
    const locks = await db.collection("households/house/operationLocks").get();
    expect(locks.docs.filter(document => !document.id.includes("cooldown"))).toHaveLength(0);
  }, 20_000);
});
