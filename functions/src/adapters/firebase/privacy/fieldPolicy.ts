type Document = Record<string, unknown>;
type PrivateField = (name: string) => boolean;

// 금융 문서에서는 조회·수명 관리에 쓰는 필드와 공개 정보만 평문으로 둡니다.
// 새로 추가되는 금액, 구형 별칭, 중첩된 거래 사본도 기본적으로 보호합니다.
function except(...fields: string[]): PrivateField {
  const visible = new Set([
    "householdId", "schemaVersion", "aggregateVersion", "version", "status", "state",
    "createdAt", "updatedAt", "deletedAt", "lifecycleState", "expiresAt", ...fields,
  ]);
  return name => !visible.has(name);
}

function only(...fields: string[]): PrivateField {
  return name => fields.includes(name.split(".")[0]);
}

const ledger = except(
  "transactionId", "transactionType", "accountingDate", "date", "creatorMemberId", "createdBy",
  "captureId", "captureLineageId", "captureLineageIds", "sourceFingerprint",
  "derivedFromTransactionId", "splitOriginalId", "splitGroupId", "splitGroup", "splitIndex", "splitTotal",
  "mergeLeafIds", "intermediateMergeHistoryIds", "recurringPlanId", "recurringTargetMonth",
);
const recurring = except(
  "planId", "dayOfMonth", "active", "isActive", "creatorMemberId", "createdBy", "firstApplicableMonth",
  "lastProcessedMonth", "lastRegisteredMonth", "processedThroughMonth", "lastExecutionKey", "processingCheckpointVersion",
);
const category = except(
  "categoryId", "key", "name", "label", "color", "icon", "sortOrder", "order", "lifecycle", "isActive",
);
const merchantRule = except("ruleId", "matchType", "priority", "active", "isActive");
const publicMerchantRule = except("ruleId", "matchType", "priority", "active", "isActive", "publicRuleVersion",
  "keyword", "merchantKeyword", "normalizedKeywords", "mapping", "categoryId", "category", "exactMatch", "lifecycle");
const balance = except("balanceId", "type", "currencyType", "localCurrencyType", "balanceVersion", "lastObservationId", "observationBoundVersion");
const asset = except(
  "quoteVersionRange",
  "assetId", "type", "subType", "currency", "stockCode", "ownerRef", "ownerDisplayName", "order", "icon", "color",
);
// 수동 보유·예수금은 수량을 1로 고정하고 사용자가 입력한 평가총액을 현재가로 저장합니다.
// 종목 종류를 바꿔도 같은 필드를 덮어쓰도록 가구별 시세 사본과 직접 입력 가능한 이름은 항상 보호합니다.
const position = except(
  "quoteVersionRange",
  "assetId", "positionId", "positionKind", "holdingType", "instrumentCode", "instrumentType", "stockCode",
  "marketCode", "market", "exchange", "currency", "priceScale", "quoteAsOf",
);
const positionHistory = except(
  "assetId", "positionId", "instrumentCode", "instrument", "observedAt", "snapshotDate", "snapshotId",
  "sourceVersion", "operation",
);
const assetSnapshot = except(
  "assetId", "localDate", "date", "ownerDisplayNames", "sourceAssetVersions", "sourceCheckpoint",
  "freshness", "calculatedAt", "finalized",
);
const dividend = except(
  "eventId", "source", "sourceDisclosureId", "disclosureAliases", "sourceReferenceHash",
  "stockCode", "stockName", "instrument", "instrumentCode", "instrumentName", "perShareAmount",
  "disclosedAt", "recordDate", "paymentDate", "paymentYear", "paidAt", "persistedAt",
);
const annualDividend = except("year", "sourceCheckpoint", "lastEventId", "freshness", "persistedAt");

const householdReads = new Map<string, PrivateField>([
  ["ledgerTransactions", ledger], ["recurringPlans", recurring], ["localCurrencyBalances", balance],
  ["categories", category], ["categorySettings", only("budget", "budgetInWon", "budgets")],
  ["merchantRules", merchantRule], ["assets", asset], ["assetSnapshots", assetSnapshot],
  ["dividendEvents", dividend], ["dividendAnnualViews", annualDividend],
]);
const legacyReads = new Map<string, PrivateField>([
  ["expenses", ledger], ["recurring_expenses", recurring], ["balances", balance], ["categories", category],
  ["budgetTransfers", except("date", "localDate")], ["merchant_rules", merchantRule], ["assets", asset],
  ["stock_holdings", position], ["crypto_holdings", position], ["asset_history", assetSnapshot],
  ["asset_snapshots", assetSnapshot], ["dividend_events", dividend], ["dividend_snapshots", annualDividend],
]);

function webPolicy(parts: string[]): PrivateField | undefined {
  if (parts.length === 2) return legacyReads.get(parts[0]);
  if (parts[0] !== "households") return;
  if (parts.length === 4) {
    // 예산과 표시 정보가 공존하는 카탈로그는 하나의 배열로 읽고 씁니다.
    if (parts[2] === "categoryCatalog" && parts[3] === "current") return only("categories");
    return householdReads.get(parts[2]);
  }
  if (parts.length === 6 && parts[2] === "assets") {
    if (parts[4] === "positions") return position;
    if (parts[4] === "positionHistory") return positionHistory;
  }
  return undefined;
}

const automation = except(
  "planId", "assetId", "operation", "kind", "nextDueDate", "configuredDay", "firstActivatedOn", "firstApplicableMonth",
  "lastAppliedMonth", "currentRevision", "revision", "revisionId", "effectiveFrom", "effectiveDate", "targetMonth",
  "executionId", "executionKey", "occurrenceId", "appliedRevision", "resultingAssetVersion", "processedAt",
);
const receipt = only("result", "transaction", "balance", "plan", "payloadSignature", "payloadFingerprint", "quickEditSnapshot");
const householdWrites = new Map<string, PrivateField>([
  ["deviceAssetClosings", only("closing")],
  ["operationsDataRepairs", except("operationId", "transactionId", "completedAt")],
  ["captureRecords", except(
    "captureId", "captureLineageId", "transactionId", "observationId", "observationType", "approvalDate",
    "fingerprintHash", "fingerprintVersion", "rawPayloadHash", "creatorMemberId", "cancellationReceiptId",
  )],
  ["ledgerDedupKeys", only("claimedAt", "cancelledAt", "cardRecipientMemberId")],
  ["runtimeProjections", only("merchantRules")], ["merchantRuleClaims", only("token")],
  ["assetAutomationPlans", automation], ["assetAutomationPlanRevisions", automation],
  ["assetAutomationExecutions", automation], ["assetAutomationRestorationRevisions", automation],
  ["assetAutomationExecutionReceipts", receipt], ["balanceObservationReceipts", receipt],
  ["captureSubmissionReceipts", receipt], ["recurringCommandReceipts", receipt], ["recurringExecutionReceipts", receipt],
]);

function serverPolicy(parts: string[], data: Document): PrivateField | undefined {
  const [root, id, collection] = parts;
  if (parts.length === 4) {
    if (root === "households") return householdWrites.get(collection);
    if (root === "operationsMigrationPlans" && collection === "candidates") return only("targetData", "amountInWon");
    if (root === "commandReceipts" && collection === "receipts" && !id.startsWith("access-")) {
      // 가구에 가입하기 전 접수하는 명령에는 아직 가구 키가 없습니다.
      if (id === "household-command" && data.householdId === undefined
          && typeof data.command === "string" && data.command.startsWith("access.")) return;
      return receipt;
    }
  }
  if (parts.length !== 2) return;
  switch (root) {
    case "captureReceipts":
    case "shortcutReceipts":
    case "shortcutHttpReceipts": return receipt;
    case "operationsMigrationPlans": return only("sourceSummary", "expectedTargetSummary", "actualTargetSummary");
    case "assetLifecycleAuditRecords": return only("reason");
    case "outboxEvents":
      // 알림 트리거용 식별자와 상태는 유지하며, 평가액·수량·납부액을 담은 본문을 보호합니다.
      if (["AssetValuationChanged", "PositionChanged", "PositionQuoteRefreshed", "AssetAutomationApplied"].includes(String(data.eventType))) {
        return only("payload");
      }
  }
  return undefined;
}

function validSegment(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && value !== "." && value !== ".." && !value.includes("/");
}

export function webReadablePrivatePath(path: string): boolean {
  const parts = path.split("/");
  return parts.every(validSegment) && webPolicy(parts) !== undefined;
}

export function privateFieldNames(path: string, data: Document): string[] {
  const parts = path.split("/");
  // 저장 형식 표시는 평문 문서에만 있습니다. 기존 암호문과 필드별 salt는 원래 정책으로 검증합니다.
  if (parts.length === 4 && parts[0] === "households" && parts[1] === data.householdId && data.publicRuleVersion === 1) {
    if (parts[2] === "merchantRules") {
      return Object.keys(data).filter(name => name !== "privateFieldsV1" && name !== "privateHouseholdIdV1" && publicMerchantRule(name));
    }
    if (parts[2] === "merchantRuleClaims" ||
        (parts[2] === "runtimeProjections" && parts[3] === "payment-capture-configuration-v1")) return [];
  }
  const protect = webPolicy(parts) ?? serverPolicy(parts, data);
  if (!protect) return [];
  return Object.keys(data).filter(name =>
    name !== "privateFieldsV1" && name !== "privateHouseholdIdV1" && protect(name));
}

export function privacyHouseholdId(path: string, data: Document): string | undefined {
  const [root, id, collection] = path.split("/");
  let owner: unknown = root === "households" ? id : undefined;
  if (root === "operationsMigrationPlans") {
    if (collection === "candidates" && typeof data.targetPath === "string") {
      const [target, householdId] = data.targetPath.split("/");
      if (target === "households") owner = householdId;
    } else if (data.scope && typeof data.scope === "object" && "householdId" in data.scope) {
      owner = data.scope.householdId;
    }
  }
  const householdId = owner ?? data.householdId ?? data.privateHouseholdIdV1;
  if ((data.householdId !== undefined && data.householdId !== householdId)
    || (data.privateHouseholdIdV1 !== undefined && data.privateHouseholdIdV1 !== householdId)) {
    throw new Error("PRIVACY_HOUSEHOLD_MISMATCH");
  }
  return validSegment(householdId) ? householdId : undefined;
}
