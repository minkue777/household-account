import { createHash } from "node:crypto";
import type { DocumentData } from "firebase-admin/firestore";

/** 서버 최초 응답과 실시간 구독의 암호문이 일치하는지 확인하는 값입니다. */
export function ledgerDigest(fields: Record<string, string>) {
  return createHash("sha256")
    .update(JSON.stringify(Object.keys(fields).sort().map(name => [name, fields[name]]))).digest("hex");
}

// 홈과 검색은 같은 원장 표시 필드만 제공합니다. 암호문, 수집 원문과 내부 이력은 보내지 않습니다.
const transactionFields = [
  "householdId", "aggregateVersion", "accountingDate", "date", "localTime", "time", "transactionType",
  "merchant", "amountInWon", "amount", "categoryId", "category", "cardType", "cardDisplay", "cardLastFour",
  "source", "cardEvidence", "localCurrencyType", "memo", "tags", "derivedFromTransactionId", "mergeLeafIds",
  "splitGroupId", "splitOriginalId", "splitIndex", "splitTotal",
];

export function pick(data: DocumentData, names: string[]): DocumentData {
  const selected: DocumentData = {};
  for (const name of names) {
    const value = data[name];
    if (value === undefined) continue;
    if (value === null || typeof value === "string" || Number.isFinite(value) ||
        ((name === "tags" || name === "mergeLeafIds") && Array.isArray(value) &&
          value.every(item => typeof item === "string"))) {
      selected[name] = value;
    } else {
      throw new Error("PRIVATE_FIELD_INVALID");
    }
  }
  return selected;
}

export function transactionData(data: DocumentData) {
  if (!Number.isSafeInteger(data.amountInWon ?? data.amount)) throw new Error("PRIVATE_AMOUNT_INVALID");
  const result = pick(data, transactionFields);
  if (data.splitGroup != null) result.splitGroup = pick(data.splitGroup, ["groupId", "originalId", "index", "total"]);
  if (data.mergedFrom != null) {
    result.mergedFrom = data.mergedFrom.map((row: DocumentData) => pick(row, ["merchant", "amount", "category", "memo", "tags"]));
  }
  return result;
}
