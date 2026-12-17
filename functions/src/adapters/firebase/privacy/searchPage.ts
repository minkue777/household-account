import { FieldPath, type DocumentData, type DocumentReference } from "firebase-admin/firestore";
import { decodeProtectedDocument } from "./fieldCipher";
import { ledgerDigest, transactionData } from "./ledgerDisplay";

const PAGE_SIZE = 5_000;
// 문서 ID가 JSON에서 이스케이프될 경우를 포함해 커서와 응답 봉투의 크기를 남겨 둡니다.
const MAX_ROW_BYTES = 8_000_000 - 16_384;

export interface LedgerRange {
  startDate: string;
  endDate: string;
  afterDate?: string;
}

/** 전 기간 검색과 기간 조회는 같은 표시 필드만 반환합니다. */
export async function readProtectedLedgerPage(
  root: DocumentReference, pendingKey: Promise<Buffer | undefined>,
  transactionType: "expense" | "income" | "all", afterId?: string, range?: LedgerRange,
) {
  let query = root.collection("ledgerTransactions").where("householdId", "==", root.id);
  // transactionType이 없는 이전 지출도 포함해야 합니다.
  if (transactionType === "income") query = query.where("transactionType", "==", "income");
  if (range) query = query.where("accountingDate", ">=", range.startDate)
    .where("accountingDate", "<=", range.endDate).orderBy("accountingDate");
  query = query.orderBy(FieldPath.documentId());
  if (afterId !== undefined) query = range ? query.startAfter(range.afterDate, afterId) : query.startAfter(afterId);
  const [key, snapshot] = await Promise.all([pendingKey, query.limit(PAGE_SIZE).get()]);
  if (!key) throw new Error("PRIVATE_KEY_MISSING");

  const transactions: Array<{ id: string; data: DocumentData; digest?: string }> = [];
  let bytes = 0;
  const docs = snapshot.docs;
  // 삭제·수입 등으로 빈 페이지가 되어도 마지막으로 검사한 문서의 정렬값으로 이어갑니다.
  function result(count: number, more: boolean) {
    const last = more ? docs[count - 1] : undefined;
    return {
      kind: "ready" as const, transactions, nextAfterId: last?.id ?? null,
      ...(range ? { nextAfterDate: last?.get("accountingDate") ?? null, scanned: count } : {}),
    };
  }
  for (const [index, doc] of docs.entries()) {
    const stored = doc.data();
    if (stored.deletedAt !== undefined || stored.lifecycleState === "deleted" || stored.lifecycleState === "superseded" ||
        (transactionType !== "all" && (stored.transactionType || "expense") !== transactionType) || typeof stored.accountingDate !== "string" ||
        stored.accountingDate < "0001-01-01" || stored.accountingDate > "9999-12-31") continue;
    const data = transactionData(decodeProtectedDocument(key, root.id, doc.ref.path, stored));
    const row = { id: doc.id, data, ...(range ? { digest: ledgerDigest(stored.privateFieldsV1) } : {}) };
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
    if (bytes > MAX_ROW_BYTES) {
      if (index === 0) throw new Error("SEARCH_ROW_TOO_LARGE");
      return result(index, true);
    }
    transactions.push(row);
  }
  return result(docs.length, docs.length === PAGE_SIZE);
}
