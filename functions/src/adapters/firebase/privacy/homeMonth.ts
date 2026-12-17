import { createHash } from "node:crypto";
import { Timestamp, type DocumentData, type DocumentReference, type DocumentSnapshot } from "firebase-admin/firestore";
import { openMap } from "./fieldCipher";
import { privateFieldNames, privacyHouseholdId } from "./fieldPolicy";

const MAX_ROWS = 500;
const MAX_BYTES = 8_000_000;
const fallback = { kind: "fallback" } as const;

// 첫 실시간 원장과 동일한 표시 필드만 제공합니다. 암호문, 수집 원문과 내부 이력은 보내지 않습니다.
const transactionFields = [
  "householdId", "aggregateVersion", "accountingDate", "date", "localTime", "time", "transactionType",
  "merchant", "amountInWon", "amount", "categoryId", "category", "cardType", "cardDisplay", "cardLastFour",
  "source", "cardEvidence", "localCurrencyType", "memo", "tags", "derivedFromTransactionId", "mergeLeafIds",
  "splitGroupId", "splitOriginalId", "splitIndex", "splitTotal",
];

function pick(data: DocumentData, names: string[]): DocumentData {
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

function transactionData(data: DocumentData) {
  if (!Number.isSafeInteger(data.amountInWon ?? data.amount)) throw new Error("PRIVATE_AMOUNT_INVALID");
  const result = pick(data, transactionFields);
  if (data.splitGroup != null) result.splitGroup = pick(data.splitGroup, ["groupId", "originalId", "index", "total"]);
  if (data.mergedFrom != null) {
    result.mergedFrom = data.mergedFrom.map((row: DocumentData) => pick(row, ["merchant", "amount", "category", "memo", "tags"]));
  }
  return result;
}

function catalogData(data: DocumentData, householdId: string) {
  if (data.householdId !== householdId || !Array.isArray(data.categories)) throw new Error("PRIVATE_CATALOG_INVALID");
  return {
    ...pick(data, ["schemaVersion", "householdId", "catalogVersion", "defaultCategoryId"]),
    categories: data.categories.map(row => pick(row, [
      "categoryId", "name", "color", "version", "sortOrder", "budgetInWon", "state",
    ])),
  };
}

function balanceData(data: DocumentData) {
  if (!Number.isSafeInteger(data.balanceInWon ?? data.balance)) throw new Error("PRIVATE_BALANCE_INVALID");
  const result = pick(data, ["localCurrencyType", "balanceInWon", "balance"]);
  if (typeof data.observedAt === "string") result.observedAt = data.observedAt;
  if (data.updatedAt instanceof Timestamp) result.updatedAtMs = data.updatedAt.toDate().getTime();
  if (data.updatedAt instanceof Date) result.updatedAtMs = data.updatedAt.getTime();
  return result;
}

// 실시간 구독에서 대조할 해시는 같은 문서 버전의 암호문 전체로 계산합니다.
function decode(key: Buffer, householdId: string, doc: DocumentSnapshot, stored: DocumentData) {
  const path = doc.ref.path;
  if (privacyHouseholdId(path, stored) !== householdId || privateFieldNames(path, stored).length) {
    throw new Error("PRIVATE_FIELD_CONFLICT");
  }
  const { privateFieldsV1: fields, ...clear } = stored;
  const values = openMap(key, householdId, path, fields);
  if (!Object.keys(values).length || privateFieldNames(path, values).length !== Object.keys(values).length) {
    throw new Error("PRIVATE_FIELDS_INVALID");
  }
  return { ...clear, ...values };
}

export async function readProtectedHomeMonth(root: DocumentReference, month: string, pendingKey: Promise<Buffer | undefined>) {
  const [key, ledger, category, currency] = await Promise.all([
    pendingKey,
    root.collection("ledgerTransactions")
      .where("householdId", "==", root.id)
      .where("accountingDate", ">=", month + "-01")
      .where("accountingDate", "<=", month + "-31")
      .orderBy("accountingDate").limit(MAX_ROWS + 1).get(),
    root.collection("categoryCatalog").doc("current").get(),
    root.collection("localCurrencyBalances").limit(MAX_ROWS + 1).get(),
  ]);
  if (!key) throw new Error("PRIVATE_KEY_MISSING");
  if (ledger.size > MAX_ROWS || currency.size > MAX_ROWS) return fallback;

  const catalog = category.exists ? catalogData(decode(key, root.id, category, category.data()!), root.id) : null;
  const transactions: Array<{ id: string; data: DocumentData; digest: string }> = [];
  const balances: Array<{ id: string; data: DocumentData }> = [];
  const result = { kind: "ready" as const, month, transactions, catalog, balances };
  // 큰 응답 하나를 끝까지 만들지 않고 각 배열의 쉼표와 UTF-8 바이트 수까지 합산합니다.
  let bytes = Buffer.byteLength(JSON.stringify(result));
  for (const doc of ledger.docs) {
    const stored = doc.data();
    if (stored.deletedAt !== undefined || stored.lifecycleState === "deleted" || stored.lifecycleState === "superseded") continue;
    const data = transactionData(decode(key, root.id, doc, stored));
    const fields = stored.privateFieldsV1;
    const digest = createHash("sha256")
      .update(JSON.stringify(Object.keys(fields).sort().map(name => [name, fields[name]]))).digest("hex");
    const row = { id: doc.id, data, digest };
    bytes += Buffer.byteLength(JSON.stringify(row)) + (transactions.length ? 1 : 0);
    if (bytes > MAX_BYTES) return fallback;
    transactions.push(row);
  }
  for (const doc of currency.docs) {
    const row = { id: doc.id, data: balanceData(decode(key, root.id, doc, doc.data())) };
    bytes += Buffer.byteLength(JSON.stringify(row)) + (balances.length ? 1 : 0);
    if (bytes > MAX_BYTES) return fallback;
    balances.push(row);
  }
  return bytes > MAX_BYTES ? fallback : result;
}
