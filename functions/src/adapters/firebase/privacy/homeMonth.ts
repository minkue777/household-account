import type { DocumentData, DocumentReference } from "firebase-admin/firestore";
import { decodeProtectedDocument } from "./fieldCipher";
import { ledgerDigest, pick, transactionData } from "./ledgerDisplay";

const MAX_ROWS = 500;
const MAX_BYTES = 8_000_000;
const fallback = { kind: "fallback" } as const;

function catalogData(data: DocumentData, householdId: string) {
  if (data.householdId !== householdId || !Array.isArray(data.categories)) throw new Error("PRIVATE_CATALOG_INVALID");
  return {
    ...pick(data, ["schemaVersion", "householdId", "catalogVersion", "defaultCategoryId"]),
    categories: data.categories.map(row => pick(row, [
      "categoryId", "name", "color", "version", "sortOrder", "budgetInWon", "state",
    ])),
  };
}

export async function readProtectedHomeMonth(root: DocumentReference, month: string, pendingKey: Promise<Buffer | undefined>) {
  const [key, ledger, category] = await Promise.all([
    pendingKey,
    root.collection("ledgerTransactions")
      .where("householdId", "==", root.id)
      .where("accountingDate", ">=", month + "-01")
      .where("accountingDate", "<=", month + "-31")
      .orderBy("accountingDate").limit(MAX_ROWS + 1).get(),
    root.collection("categoryCatalog").doc("current").get(),
  ]);
  if (!key) throw new Error("PRIVATE_KEY_MISSING");
  if (ledger.size > MAX_ROWS) return fallback;

  const catalog = category.exists ? catalogData(decodeProtectedDocument(key, root.id, category.ref.path, category.data()!), root.id) : null;
  const transactions: Array<{ id: string; data: DocumentData; digest: string }> = [];
  // 기존 웹의 v1 응답 검사에 필요한 빈 목록만 유지합니다.
  const result = { kind: "ready" as const, month, transactions, catalog, balances: [] };
  // 큰 응답 하나를 끝까지 만들지 않고 각 배열의 쉼표와 UTF-8 바이트 수까지 합산합니다.
  let bytes = Buffer.byteLength(JSON.stringify(result));
  for (const doc of ledger.docs) {
    const stored = doc.data();
    if (stored.deletedAt !== undefined || stored.lifecycleState === "deleted" || stored.lifecycleState === "superseded") continue;
    const data = transactionData(decodeProtectedDocument(key, root.id, doc.ref.path, stored));
    const row = { id: doc.id, data, digest: ledgerDigest(stored.privateFieldsV1) };
    bytes += Buffer.byteLength(JSON.stringify(row)) + (transactions.length ? 1 : 0);
    if (bytes > MAX_BYTES) return fallback;
    transactions.push(row);
  }
  return bytes > MAX_BYTES ? fallback : result;
}
