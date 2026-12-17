import { FieldPath, type DocumentData, type DocumentReference } from "firebase-admin/firestore";
import { decodeProtectedDocument } from "./fieldCipher";
import { transactionData } from "./ledgerDisplay";

const PAGE_SIZE = 5_000;
// 문서 ID가 JSON에서 이스케이프될 경우를 포함해 커서와 응답 봉투의 크기를 남겨 둡니다.
const MAX_ROW_BYTES = 8_000_000 - 16_384;

/** 검색어는 기기에 두고, 서버에서는 현재 가구의 검색·편집용 거래만 반환합니다. */
export async function readProtectedSearchPage(
  root: DocumentReference, pendingKey: Promise<Buffer | undefined>, transactionType: "expense" | "income", afterId?: string,
) {
  let query = root.collection("ledgerTransactions").where("householdId", "==", root.id);
  // transactionType이 없는 이전 지출도 포함해야 합니다.
  if (transactionType === "income") query = query.where("transactionType", "==", "income");
  query = query.orderBy(FieldPath.documentId());
  if (afterId !== undefined) query = query.startAfter(afterId);
  const [key, snapshot] = await Promise.all([pendingKey, query.limit(PAGE_SIZE).get()]);
  if (!key) throw new Error("PRIVATE_KEY_MISSING");

  const transactions: Array<{ id: string; data: DocumentData }> = [];
  let bytes = 0;
  const docs = snapshot.docs;
  for (const [index, doc] of docs.entries()) {
    const stored = doc.data();
    if (stored.deletedAt !== undefined || stored.lifecycleState === "deleted" || stored.lifecycleState === "superseded" ||
        (stored.transactionType || "expense") !== transactionType || typeof stored.accountingDate !== "string" ||
        stored.accountingDate < "0001-01-01" || stored.accountingDate > "9999-12-31") continue;
    const data = transactionData(decodeProtectedDocument(key, root.id, doc.ref.path, stored));
    const row = { id: doc.id, data };
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
    if (bytes > MAX_ROW_BYTES) {
      if (index === 0) throw new Error("SEARCH_ROW_TOO_LARGE");
      return { kind: "ready" as const, transactions, nextAfterId: docs[index - 1].id };
    }
    transactions.push(row);
  }
  // 한 페이지 전체가 삭제·수입이어도 마지막으로 검사한 문서에서 이어갑니다.
  const nextAfterId = docs.length === PAGE_SIZE ? docs[docs.length - 1].id : null;
  return { kind: "ready" as const, transactions, nextAfterId };
}
