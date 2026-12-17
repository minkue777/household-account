import { deleteApp, initializeApp, type App } from "firebase-admin/app";
import { getFirestore, Timestamp, type DocumentData, type Firestore } from "firebase-admin/firestore";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { principalClaimId } from "../../../src/adapters/firebase/access/firebasePrincipalMembershipClaim";
import { FirebaseDividendEventRuntimeRepository } from "../../../src/adapters/firebase/dividends/firebaseDividendEventRuntimeRepository";
import { FirebaseLocalCurrencyBalanceStore } from "../../../src/adapters/firebase/local-currency/firebaseLocalCurrencyBalanceStore";
import { FirebaseCaptureConfigurationQuery } from "../../../src/adapters/firebase/payment-capture/firebaseCaptureConfigurationQuery";
import { FirebaseCaptureLedgerPersistence } from "../../../src/adapters/firebase/payment-capture/firebaseCaptureLedgerPersistence";
import { FirebaseCaptureSubmissionReceiptStore, Sha256CapturePayloadFingerprint } from "../../../src/adapters/firebase/payment-capture/firebaseCaptureSubmissionReceiptStore";
import { FirebaseAssetSnapshotProjectionSource, FirebaseAssetSnapshotProjectionStore } from "../../../src/adapters/firebase/portfolio/firebaseAssetSnapshotProjection";
import { FirebaseDividendHoldingQuery } from "../../../src/adapters/firebase/portfolio/firebaseDividendHoldingQuery";
import { FirebasePortfolioRuntimeStore } from "../../../src/adapters/firebase/portfolio/firebasePortfolioRuntimeStore";
import { privacyFirestore } from "../../../src/adapters/firebase/privacy/householdPrivacy";
import { createLedgerHouseholdCommandHandlers } from "../../../src/bootstrap/commands/ledgerHouseholdCommandHandlers";
import { createPortfolioHouseholdCommandHandlers } from "../../../src/bootstrap/commands/portfolioHouseholdCommandHandlers";
import { homeMonthQuery } from "../../../src/bootstrap/queries/homeMonthQuery";
import { assetStatisticsQuery } from "../../../src/bootstrap/queries/assetStatisticsQuery";
import { privateFieldsQuery } from "../../../src/bootstrap/queries/privateFieldsQuery";
import { createBalanceObservationIntakeApplication } from "../../../src/contexts/household-finance/local-currency/application/balanceObservationIntakeApplication";
import { createLocalCurrencyBalanceApplication } from "../../../src/contexts/household-finance/local-currency/application/localCurrencyBalanceApplication";
import { createCaptureBranchSubmissionApplication } from "../../../src/contexts/payment-capture/android-payment-ingestion/application/captureBranchSubmissionApplication";
import { createCaptureSubmissionApplication } from "../../../src/contexts/payment-capture/android-payment-ingestion/application/captureSubmissionApplication";
import { createCaptureTransactionGatewayApplication } from "../../../src/contexts/payment-capture/android-payment-ingestion/application/captureTransactionGatewayApplication";
import { createAssetSnapshotProjectionApplication } from "../../../src/contexts/portfolio/core/application/assetSnapshotProjectionApplication";
import { paymentCommand } from "../../support/capture-submission-command";
import { categoryCatalogDocument } from "../../support/category-catalog-document";
import { cancelTransformedApproval } from "./finance-commands/capture";
import { actor, execute, HOUSEHOLD_ID, REQUESTED_AT } from "./finance-commands/commandFixture";
import { processRecurringMonth } from "./finance-commands/recurring";

const projectId = "demo-household-private-operations";
const household = `households/${HOUSEHOLD_ID}`;

function expectSealed(data: DocumentData, ...names: string[]) {
  for (const name of names) {
    expect(data).not.toHaveProperty(name);
    expect(data.privateFieldsV1?.[name]).toEqual(expect.any(String));
  }
}

function submissions(db: Firestore) {
  return createCaptureSubmissionApplication({
    branches: createCaptureBranchSubmissionApplication({
      receipts: new FirebaseCaptureSubmissionReceiptStore(db),
      payloads: new Sha256CapturePayloadFingerprint(),
      transactions: createCaptureTransactionGatewayApplication({
        ledger: new FirebaseCaptureLedgerPersistence(db), configuration: new FirebaseCaptureConfigurationQuery(db),
      }),
      balances: createBalanceObservationIntakeApplication({
        balances: createLocalCurrencyBalanceApplication(new FirebaseLocalCurrencyBalanceStore(db), { now: () => REQUESTED_AT }),
      }),
    }),
  });
}

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("보호 가구의 실제 Firestore 처리 경로", () => {
  let app: App;
  let raw: Firestore;
  let db: Firestore;

  beforeAll(() => {
    app = initializeApp({ projectId }, projectId);
    raw = getFirestore(app);
  });
  beforeEach(async () => {
    const host = process.env.FIRESTORE_EMULATOR_HOST;
    const cleared = await fetch(`http://${host}/emulator/v1/projects/${projectId}/databases/(default)/documents`, { method: "DELETE" });
    if (!cleared.ok) throw new Error("EMULATOR_RESET_FAILED");
    const keys = new Map<string, Buffer>();
    db = privacyFirestore(raw, {
      async wrap(id, key) { keys.set(id, key); return "test-key"; },
      async unwrap(id, wrapped) {
        if (!keys.has(id) || wrapped !== "test-key") throw new Error("INVALID_TEST_KEY");
        return keys.get(id)!;
      },
    });
    await raw.doc("operations/householdPrivacy").set({ version: 1, encryptNewHouseholds: true });
    await db.doc(household).create({ lifecycleState: "active", aggregateVersion: 1 });
    await db.doc(`principalMembershipClaims/${principalClaimId(actor.principalUid)}`).set({
      householdId: HOUSEHOLD_ID, principalUid: actor.principalUid, memberId: actor.actingMemberId,
      lifecycleState: "active", capabilities: actor.capabilities,
    });
  });
  afterAll(async () => { await deleteApp(app); });

  it("월 첫 조회는 암호화된 원장과 카탈로그·잔액을 목록 정렬과 갱신 시각까지 복구한다", async () => {
    await db.doc(`${household}/memberships/${actor.principalUid}`).set({
      principalUid: actor.principalUid, memberId: actor.actingMemberId, lifecycleState: "active", householdId: HOUSEHOLD_ID,
    });
    const common = { householdId: HOUSEHOLD_ID, amountInWon: 100, merchant: "식당" };
    const updatedAtMs = 1796789123456;
    await Promise.all([
      db.doc(`${household}/ledgerTransactions/a`).set({ ...common, accountingDate: "2026-07-20" }),
      db.doc(`${household}/ledgerTransactions/b`).set({ ...common, accountingDate: "2026-07-02" }),
      db.doc(`${household}/ledgerTransactions/c`).set({ ...common, accountingDate: "2026-08-01" }),
      db.doc(`${household}/categoryCatalog/current`).set(categoryCatalogDocument(HOUSEHOLD_ID, [{ categoryId: "food" }])),
      db.doc(`${household}/localCurrencyBalances/local`).set({
        householdId: HOUSEHOLD_ID, localCurrencyType: "local", balanceInWon: 500, updatedAt: Timestamp.fromMillis(updatedAtMs),
      }),
    ]);
    const result = await homeMonthQuery(db).execute({ principalUid: actor.principalUid, actor, envelope: {
      contractVersion: "household-query.v1", queryId: "home", query: "ledger.get-home-month.v1",
      householdId: HOUSEHOLD_ID, payload: { month: "2026-07" },
    } });
    expect(result).toMatchObject({
      kind: "ready", month: "2026-07",
      transactions: [{ id: "b", data: common }, { id: "a", data: common }],
      catalog: { categories: [{ categoryId: "food" }] },
      balances: [{ id: "local", data: { balanceInWon: 500, localCurrencyType: "local", updatedAtMs } }],
    });
    expect(JSON.stringify(result)).not.toContain("privateFieldsV1");
  });

  it("승인과 잔액을 한 번만 처리하고 빠른 수정 후 원래 승인으로 취소한다", async () => {
    await db.doc(`${household}/registeredCards/kb`).set({
      ownerMemberId: actor.actingMemberId, companyLabel: "국민", lastFour: "1234", lifecycleState: "active",
    });
    await db.doc(`${household}/categoryCatalog/current`).set(categoryCatalogDocument(
      HOUSEHOLD_ID, [{ categoryId: "etc" }, { categoryId: "food", budgetInWon: 310000 }], { defaultCategoryId: "etc" },
    ));
    const service = submissions(db);
    function command(rootIdempotencyKey: string, observationType: "approval" | "cancellation" = "approval") {
      const input = paymentCommand({
        rootIdempotencyKey, originChannel: "android-notification", observationType,
        ...(rootIdempotencyKey === "first" ? { balance: {
          branchId: "balance", currencyType: "gyeonggi", balanceInWon: 123456, observedAt: "2026-07-19T10:05:01+09:00",
        } } : {}),
      });
      return { ...input, actor: { ...input.actor, householdId: HOUSEHOLD_ID, actingMemberId: actor.actingMemberId } };
    }
    const first = await service.submit(command("first"));
    expect(first).toMatchObject({ kind: "success", value: {
      transactionResult: { kind: "created", quickEditSnapshot: { amountInWon: 12000, merchant: "가맹점 A" } },
      balanceResult: { kind: "recorded" },
    } });
    if (first.kind !== "success" || first.value.transactionResult?.kind !== "created") throw new Error("APPROVAL_REQUIRED");
    const { transactionId } = first.value.transactionResult;
    expect(await service.submit(command("first"))).toEqual(first);
    expect(await service.submit(command("again"))).toMatchObject({ value: {
      transactionResult: { kind: "duplicate", existingTransactionId: transactionId },
    } });
    const ledger = `${household}/ledgerTransactions/${transactionId}`;
    const stored = (await raw.doc(ledger).get()).data()!;
    expect(stored.accountingDate).toBe("2026-07-19");
    expectSealed(stored, "merchant", "originalMerchant", "amountInWon", "amount", "categoryId", "category",
      "cardDisplay", "canonicalCardId", "localTime", "time");
    const capture = await raw.collection(`${household}/captureRecords`).get();
    expect(capture.size).toBe(1);
    expectSealed(capture.docs[0].data(), "merchant", "cardEvidence", "amountInWon", "occurredAt");
    expectSealed((await raw.collection(`${household}/captureSubmissionReceipts`).get()).docs[0].data(), "transaction", "balance");
    expectSealed((await raw.collection(`${household}/balanceObservationReceipts`).get()).docs[0].data(), "payloadFingerprint", "result");
    expectSealed((await raw.doc(`${household}/localCurrencyBalances/gyeonggi`).get()).data()!, "balanceInWon");
    expectSealed((await raw.collection("balances").get()).docs[0].data(), "balance", "balanceInWon");
    expectSealed((await raw.doc(`${household}/categoryCatalog/current`).get()).data()!, "categories");
    const edit = () => execute(createLedgerHouseholdCommandHandlers(db), "ledger.update-transaction.v1", "edit", {
      transactionId, expectedVersion: 1, rememberForNextTime: true,
      patch: { amountInWon: 9000, categoryId: "food", merchant: "수정 상호", memo: "점심", tags: ["외식"] },
    });
    const edited = await edit();
    expect(await edit()).toEqual(edited);
    expect((await db.doc(ledger).get()).data()).toMatchObject({
      amountInWon: 9000, originalMerchant: "가맹점 A", merchant: "수정 상호", memo: "점심", tags: ["외식"], aggregateVersion: 2,
    });
    expectSealed((await raw.doc(ledger).get()).data()!, "memo", "tags", "amountInWon", "originalMerchant");
    expectSealed((await raw.collection(`${household}/merchantRules`).get()).docs[0].data(), "keyword", "normalizedKeywords", "mapping");
    const receipts = await raw.collectionGroup("receipts").where("householdId", "==", HOUSEHOLD_ID).get();
    expect(receipts.size).toBeGreaterThan(1);
    for (const doc of receipts.docs) expectSealed(doc.data(), "result");
    const cancel = command("cancel", "cancellation");
    const cancelled = await service.submit(cancel);
    expect(cancelled).toMatchObject({ value: { transactionResult: { kind: "cancelled", transactionIds: [transactionId] } } });
    expect(await service.submit(cancel)).toEqual(cancelled);
    expect((await raw.doc(ledger).get()).exists).toBe(false);
    expect((await db.doc(`${household}/localCurrencyBalances/gyeonggi`).get()).get("balanceInWon")).toBe(123456);
  }, 30_000);

  it("캐시백 결제를 월별로 분할한 후 원승인 취소 시 모든 파생 거래가 사라진다", async () => {
    await cancelTransformedApproval(db, { transformation: "monthly-split", gross: 10001, cashback: 500 });
  });

  it("가구와 구형 정기지출의 체크포인트를 함께 갱신하고 한 번만 등록한다", async () => {
    await processRecurringMonth(db);
    expectSealed((await raw.collection("recurring_expenses").get()).docs[0].data(), "amount", "category", "merchant", "memo");
    expectSealed((await raw.collection(`${household}/recurringPlans`).get()).docs[0].data(), "amountInWon", "categoryId", "merchant");
  });

  it("자산 평가, 보유 이력과 연간 배당 집계에서 원본과 사본의 개인 금액을 보호한다", async () => {
    const handlers = createPortfolioHouseholdCommandHandlers(db);
    const { assetId } = await execute(handlers, "portfolio.create-asset.v1", "asset", { asset: {
      name: "투자 계좌", type: "stock", ownerRef: { kind: "household" }, currentBalance: 0, memo: "저축",
    } }) as { assetId: string };
    const { positionId } = await execute(handlers, "portfolio.add-position.v1", "position", {
      assetId, positionKind: "stock", expectedAssetVersion: 1,
      position: { market: "KRX", instrumentType: "etf", stockCode: "123456", stockName: "ETF", quantity: 10, avgPrice: 700, currentPrice: 900 },
    }) as { positionId: string };
    await execute(handlers, "portfolio.update-position.v1", "change", {
      assetId, positionId, positionKind: "stock", expectedAssetVersion: 2, expectedVersion: 1, changes: { quantity: 11 },
    });
    const assetPath = `${household}/assets/${assetId}`;
    const positionPath = `${assetPath}/positions/${positionId}`;
    expectSealed((await raw.doc(assetPath).get()).data()!, "name", "currentBalance", "memo", "costBasis");
    expectSealed((await raw.doc(positionPath).get()).data()!, "quantity", "averagePriceInWon", "lastQuote");
    expect((await db.doc(positionPath).get()).data()).toMatchObject({ instrumentCode: "123456", quantity: 11, averagePriceInWon: 700 });
    const history = await raw.collection(`${assetPath}/positionHistory`).get();
    expect(history.size).toBe(2);
    for (const doc of history.docs) expectSealed(doc.data(), "quantity");
    const events = await raw.collection("outboxEvents").where("eventType", "in", ["AssetValuationChanged", "PositionChanged"]).get();
    expect(events.size).toBeGreaterThan(1);
    for (const doc of events.docs) expectSealed(doc.data(), "payload");
    const snapshots = new FirebaseAssetSnapshotProjectionStore(db);
    const projection = createAssetSnapshotProjectionApplication({
      source: new FirebaseAssetSnapshotProjectionSource(new FirebasePortfolioRuntimeStore(db)), store: snapshots,
    });
    const request = { householdId: HOUSEHOLD_ID, localDate: "2026-07-21", sourceCheckpoint: "checkpoint", calculatedAt: REQUESTED_AT };
    expect((await projection.project(request)).kind).toBe("projected");
    expect((await projection.project(request)).kind).toBe("replayed");
    expectSealed((await raw.doc(`${household}/assetSnapshots/2026-07-21`).get()).data()!, "total", "financial", "byType", "byOwnerRefKey");
    expect(await snapshots.latestBefore({ householdId: HOUSEHOLD_ID, localDate: "2026-07-22" })).toMatchObject({ total: 9900 });

    const evidence = await new FirebaseDividendHoldingQuery(db).listPositionHistory({
      householdId: HOUSEHOLD_ID, sourceAssetIds: [assetId], instrumentCode: "123456",
    });
    expect(evidence.map(row => row.quantity).sort((a, b) => a - b)).toEqual([10, 11]);
    const dividends = new FirebaseDividendEventRuntimeRepository(db);
    const event = {
      eventId: "event", aggregateVersion: 1, status: "announced", householdId: HOUSEHOLD_ID, instrumentCode: "123456",
      instrumentName: "ETF", sourceDisclosureId: "notice", sourceAssetIds: [assetId],
      recordDate: "2026-07-21", paymentDate: "2026-07-30", perShareAmount: 50,
    } as const;
    await db.doc("dividend_events/event").create(event);
    await db.doc(`${household}/memberships/${actor.principalUid}`).set({
      principalUid: actor.principalUid, memberId: actor.actingMemberId, lifecycleState: "active", householdId: HOUSEHOLD_ID,
    });
    const envelope = { contractVersion: "household-query.v1", queryId: "statistics", householdId: HOUSEHOLD_ID } as const;
    const readYear = () => assetStatisticsQuery(db, "dividends").execute({ principalUid: actor.principalUid, actor, envelope: {
      ...envelope, query: "reporting.get-dividend-year.v1", payload: { year: 2026 },
    } });
    await expect(readYear()).resolves.toMatchObject({
      kind: "ready", events: [{ id: "event", data: { instrumentCode: "123456", status: "announced" } }], snapshot: null,
    });
    const fixed = await dividends.transition({
      event: { ...event, documentId: "event" }, targetStatus: "fixed", observedAt: REQUESTED_AT, eligibleQuantity: 11,
      evidence: [{ ...evidence.find(row => row.quantity === 11)!, selectionKind: "exact" }], idempotencyKey: "fix",
    });
    expect(fixed.kind).toBe("changed");
    await dividends.rebuildAllAnnualProjections({ observedAt: REQUESTED_AT, sourceCheckpoint: "checkpoint" });
    const annual = `dividend_snapshots/${HOUSEHOLD_ID}_2026`;
    const [notice, summary] = await raw.getAll(raw.doc("dividend_events/event"), raw.doc(annual));
    expectSealed(notice.data()!, "eligibleQuantity", "totalAmount", "eligibilityContributions");
    expectSealed(summary.data()!, "events", "monthlyData", "monthlyAmounts");
    expect((await db.doc(annual).get()).get("monthlyAmounts")[6]).toBe(550);

    await expect(assetStatisticsQuery(db, "history").execute({ principalUid: actor.principalUid, actor, envelope: {
      ...envelope, query: "reporting.get-asset-history.v1", payload: { endDate: request.localDate },
    } })).resolves.toMatchObject({ kind: "ready", rows: [{ data: { localDate: request.localDate, total: 9900 } }] });
    await expect(readYear()).resolves.toMatchObject({
      kind: "ready", events: [{ id: "event", data: { eligibleQuantity: 11, totalAmount: 550 } }],
      snapshot: { monthlyData: [0, 0, 0, 0, 0, 0, 550, 0, 0, 0, 0, 0], events: { event: { quantity: 11, totalAmount: 550 } } },
    });
    const items = [notice, summary].map(doc => ({ path: doc.ref.path, fields: doc.get("privateFieldsV1") }));
    await expect(privateFieldsQuery(db).execute({ principalUid: actor.principalUid, actor, envelope: {
      contractVersion: "household-query.v1", queryId: "dividends", query: "privacy.open-fields.v1",
      householdId: HOUSEHOLD_ID, payload: { items },
    } })).resolves.toMatchObject({ items: [
      { eligibleQuantity: 11, totalAmount: 550 },
      { monthlyData: [0, 0, 0, 0, 0, 0, 550, 0, 0, 0, 0, 0], events: { event: { quantity: 11, totalAmount: 550 } } },
    ] });
  }, 30_000);
});
