import type { Firestore } from "firebase-admin/firestore";
import { describe, expect, it, vi } from "vitest";
import { FirebaseHouseholdCommandReceiptAdapter } from "../../../src/adapters/firebase/commands/firebaseHouseholdCommandInfrastructure";
import { FirebaseShortcutHttpReceiptAdapter } from "../../../src/adapters/firebase/payment-capture/firebaseShortcutHttpInfrastructure";
import {
  privateFieldNames, privacyHouseholdId, webReadablePrivatePath,
} from "../../../src/adapters/firebase/privacy/fieldPolicy";
import { InMemoryFirestore } from "../../support/in-memory-firestore";

function fields(names: string[]) {
  return Object.fromEntries(names.map(name => [name, 1]));
}

describe("가구별 금융 문서의 저장 필드", () => {
  it.each(["households/h/ledgerTransactions/t", "expenses/t"])("%s의 날짜와 파생 관계를 조회할 수 있고 원본과 사본은 보호한다", path => {
    const personal = [
      "amountInWon", "amount", "foreignPayment", "merchant", "originalMerchant", "memo", "tags", "category", "categoryId",
      "localTime", "time", "cardDisplay", "cardType", "cardLastFour", "cardName", "lastFour", "canonicalCardId",
      "cardEvidence", "captureCardEvidence", "localCurrencyType", "mergedFrom", "mergeLeafSnapshots", "provenance",
    ];
    const index = [
      "transactionId", "transactionType", "accountingDate", "date", "splitGroupId", "splitOriginalId", "splitGroup",
      "derivedFromTransactionId", "captureLineageId", "captureLineageIds", "sourceFingerprint", "mergeLeafIds",
    ];
    expect(privateFieldNames(path, { ...fields([...personal, ...index]), householdId: "h" })).toEqual(personal);
  });

  it.each([
    ["households/h/captureRecords/a", ["amountInWon", "approvalAmountInWon", "foreignPayment", "occurredAt",
      "cardEvidence", "canonicalCardId", "merchant", "originalMerchant"], ["approvalDate", "captureLineageId"]],
    ["households/h/merchantRules/r", ["keyword", "normalizedKeywords", "mapping", "categoryId"], ["ruleId"]],
    ["merchant_rules/r", ["merchantKeyword", "mapping", "category"], ["ruleId"]],
    ["households/h/merchantRuleClaims/r", ["token"], ["ruleId"]],
    ["households/h/runtimeProjections/payment-capture-configuration-v1", ["merchantRules"], ["cards", "activeCategoryIds"]],
    ["households/h/categoryCatalog/current", ["categories"], ["defaultCategoryId", "categoryAliases"]],
    ["categories/c", ["budgetInWon", "budget"], ["name", "label", "color"]],
    ["budgetTransfers/b", ["amount", "fromCategory", "toCategory"], ["date"]],
    ["households/h/recurringPlans/r", ["amountInWon", "merchant", "memo", "categoryId"], ["planId", "dayOfMonth"]],
    ["recurring_expenses/r", ["amount", "merchant", "memo", "category"], ["dayOfMonth"]],
    ["households/h/localCurrencyBalances/c", ["balanceInWon"], ["localCurrencyType"]],
    ["balances/c", ["balance", "balanceInWon"], ["type", "currencyType"]],
    ["households/h/assets/a", ["name", "memo", "costBasis", "currentBalance", "initialInvestment", "automation"], ["stockCode"]],
    ["assets/a", ["name", "memo", "loanMonthlyPaymentAmount", "loanInterestRate", "recurringContributionAmount"], ["stockCode"]],
    ["households/h/assetAutomationPlans/p", ["amountInWon", "annualInterestRate"], ["assetId", "status", "nextDueDate"]],
    ["households/h/assetAutomationPlanRevisions/r", ["amountInWon", "annualInterestRate"], ["planId"]],
    ["households/h/assetAutomationExecutions/m", ["appliedAmountInWon", "balanceDeltaInWon", "resultingBalanceInWon"], ["targetMonth"]],
    ["households/h/assetSnapshots/s", ["total", "financial", "byType", "byOwnerRefKey"], ["localDate", "ownerDisplayNames"]],
    ["asset_history/s", ["balance"], ["date"]],
    ["asset_snapshots/s", ["total", "financial"], ["date"]],
    ["households/h/assets/a/positions/p", ["quantity", "averagePriceInWon", "lastQuote"], ["instrumentCode", "market", "positionKind"]],
    ["households/h/assets/a/positionHistory/s", ["quantity"], ["instrument", "snapshotDate"]],
    ["stock_holdings/p", ["quantity", "avgPrice", "currentPrice"], ["stockCode"]],
    ["crypto_holdings/p", ["quantity", "avgPrice", "currentPrice"], ["marketCode"]],
    ["dividend_events/d", ["totalAmount", "eligibleQuantity", "eligibilityContributions"],
      ["stockCode", "recordDate", "paymentDate", "perShareAmount", "sourceDisclosureId", "disclosureAliases"]],
    ["dividend_snapshots/y", ["events", "monthlyData", "monthlyAmounts"], ["year"]],
    ["households/h/dividendAnnualViews/y", ["events", "monthlyAmounts"], ["year"]],
    ["households/h/dividendEvents/d", ["quantity", "totalAmount"], ["stockCode", "paymentDate"]],
  ] as [string, string[], string[]][])("%s의 조회 필드와 보호 필드를 분리한다", (path, personal, visible) => {
    expect(privateFieldNames(path, {
      ...fields([...personal, ...visible]), householdId: "h", schemaVersion: 1, lifecycleState: "active",
      privateHouseholdIdV1: "h", privateFieldsV1: {},
    })).toEqual(personal);
  });

  it.each(["manual", "cash", "bond"])("직접 입력한 %s 평가총액과 이름이 공용 시세로 취급되지 않는다", holdingType => {
    expect(privateFieldNames("households/h/assets/a/positions/p", {
      holdingType, instrument: { name: "가족 예수금" }, instrumentName: "가족 예수금", lastQuote: { priceInWon: 3000 },
    })).toEqual(["instrument", "instrumentName", "lastQuote"]);
    expect(privateFieldNames("stock_holdings/p", { holdingType, stockName: "예수금", currentPrice: 3000 }))
      .toEqual(["stockName", "currentPrice"]);
  });

  it("금액이 담긴 재처리 기록과 전환 자료도 같은 가구의 보호 대상이다", () => {
    expect(privateFieldNames("households/h/recurringCommandReceipts/r", { payloadSignature: "금액", plan: {} }))
      .toEqual(["payloadSignature", "plan"]);
    expect(privateFieldNames("households/h/balanceObservationReceipts/r", { payloadFingerprint: "금액", result: {} }))
      .toEqual(["payloadFingerprint", "result"]);
    expect(privateFieldNames("households/h/captureSubmissionReceipts/r", { transaction: {}, balance: {} }))
      .toEqual(["transaction", "balance"]);
    expect(privateFieldNames("operationsMigrationPlans/p", { sourceSummary: {}, expectedTargetSummary: {}, actualTargetSummary: {} }))
      .toEqual(["sourceSummary", "expectedTargetSummary", "actualTargetSummary"]);
    expect(privateFieldNames("operationsMigrationPlans/p/candidates/c", { index: 1, targetData: {}, amountInWon: 0 }))
      .toEqual(["targetData", "amountInWon"]);
    for (const eventType of ["AssetValuationChanged", "PositionChanged", "PositionQuoteRefreshed", "AssetAutomationApplied"]) {
      expect(privateFieldNames("outboxEvents/e", { eventType, occurredAt: "now", payload: {} })).toEqual(["payload"]);
    }
    expect(privateFieldNames("outboxEvents/e", { eventType: "TransactionRecorded", payload: { transactionId: "t" } })).toEqual([]);
  });

  it("등록 카드·회원·공용 종목 데이터 및 파싱 실패 진단의 저장 계약을 변경하지 않는다", () => {
    for (const path of ["households/h/registeredCards/c", "registered_cards/c", "households/h", "households/h/members/m",
      "households/h/assetOwnerProfiles/p", "marketData/catalog/items/i", "notification_debug_logs/log"]) {
      expect(privateFieldNames(path, { name: "A", lastFour: "0123", title: "", fullText: "원문" })).toEqual([]);
    }
  });
});

describe("복호화 범위", () => {
  it("웹에서는 실제 가구 조회 경로와 가구별 구형 자료의 문서만 허용한다", () => {
    for (const path of ["households/h/categoryCatalog/current", "households/h/assets/a/positions/p", "households/h/ledgerTransactions/t",
      "recurring_expenses/p", "dividend_snapshots/y", "dividend_events/d"]) expect(webReadablePrivatePath(path)).toBe(true);
    for (const path of ["households/h/categoryCatalog/other", "households/h/ledgerTransactions", "households/h/ledgerTransactions/t/private/x",
      "households//assets/a", "households/../assets/a", "households/h/captureRecords/c", "households/h/recurringCommandReceipts/r",
      "other/h/assets/a/positions/p", "outboxEvents/e", "commandReceipts/ledger/receipts/t", "shortcutHttpReceipts/r",
      "operationsMigrationPlans/p/candidates/c", "notification_debug_logs/log"]) expect(webReadablePrivatePath(path)).toBe(false);
  });

  it("부분 조회와 이전 자료에서 키의 소유 가구를 복원하고 경로와 필드의 불일치를 거부한다", () => {
    expect(privacyHouseholdId("households/h/assets/a", {})).toBe("h");
    expect(privacyHouseholdId("expenses/e", { privateHouseholdIdV1: "h" })).toBe("h");
    expect(privacyHouseholdId("operationsMigrationPlans/p", { scope: { householdId: "h" } })).toBe("h");
    expect(privacyHouseholdId("operationsMigrationPlans/p/candidates/c", { targetPath: "households/h/assets/a" })).toBe("h");
    expect(privacyHouseholdId("expenses/e", {})).toBeUndefined();
    expect(privacyHouseholdId("expenses/e", { householdId: "x/y" })).toBeUndefined();
    expect(() => privacyHouseholdId("households/h/assets/a", { householdId: "other" })).toThrow("PRIVACY_HOUSEHOLD_MISMATCH");
    expect(() => privacyHouseholdId("expenses/e", { householdId: "h", privateHouseholdIdV1: "other" }))
      .toThrow("PRIVACY_HOUSEHOLD_MISMATCH");
  });

  it("명령·단축어 완료 시 결과를 포함한 부분 갱신 자체에 검증한 가구를 동봉한다", async () => {
    const memory = new InMemoryFirestore();
    const db = memory as unknown as Firestore;
    const writes = vi.spyOn(memory, "write");
    const requestedAt = "2026-12-16T00:00:00Z";
    const commands = new FirebaseHouseholdCommandReceiptAdapter(db);
    const command = { principalUid: "u", command: "ledger.test.v1", householdId: "h", receiptId: "r", payloadHash: "hash", requestedAt };
    await commands.claim(command);
    await commands.complete({ ...command, result: { kind: "success", commandId: "c", data: {} }, completedAt: requestedAt });
    const shortcut = new FirebaseShortcutHttpReceiptAdapter(db);
    const claim = await shortcut.claim({ receiptKey: "shortcut", payloadHash: "hash", householdId: "h" });
    if (claim.kind !== "claimed") throw new Error("SHORTCUT_CLAIM_FAILED");
    await shortcut.finish({ receiptKey: "shortcut", leaseToken: claim.leaseToken, result: { kind: "balance-recorded" } });
    const completed = writes.mock.calls.filter(([, data]) => "result" in data);
    expect(completed).toHaveLength(2);
    for (const [path, data] of completed) {
      expect(privacyHouseholdId(path, data)).toBe("h");
      expect(privateFieldNames(path, data)).toEqual(["result"]);
    }
  });
});
