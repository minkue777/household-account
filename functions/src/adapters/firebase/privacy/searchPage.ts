import { FieldPath, type DocumentData, type DocumentReference } from "firebase-admin/firestore";
import type { DevicePilotKey } from "./devicePilot";
import { decodeProtectedDocument, sealFieldKeys } from "./fieldCipher";
import { deviceTransaction, ledgerDigest, transactionData } from "./ledgerDisplay";

const PAGE_SIZE = 5_000;
const DEVICE_PAGE_SIZE = 1_000;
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
  transactionType: "expense" | "income" | "all", afterId?: string, range?: LedgerRange, pilot?: DevicePilotKey,
) {
  let query = root.collection("ledgerTransactions").where("householdId", "==", root.id);
  // transactionType이 없는 이전 지출도 포함해야 합니다.
  if (transactionType === "income") query = query.where("transactionType", "==", "income");
  if (range) query = query.where("accountingDate", ">=", range.startDate)
    .where("accountingDate", "<=", range.endDate).orderBy("accountingDate");
  query = query.orderBy(FieldPath.documentId());
  if (afterId !== undefined) query = range ? query.startAfter(range.afterDate, afterId) : query.startAfter(afterId);
  const limit = pilot ? DEVICE_PAGE_SIZE : PAGE_SIZE;
  const [key, snapshot] = await Promise.all([pendingKey, query.limit(limit).get()]);
  if (!key) throw new Error("PRIVATE_KEY_MISSING");

  const transactions: Array<{ id: string; data: DocumentData; digest?: string; fields?: Record<string, string> }> = [];
  const items: Array<{ path: string; fields: Record<string, string> }> = [];
  let bytes = 0;
  let keyBytes = 2 + 16; // 키 배열의 괄호와 GCM 인증 태그
  const docs = snapshot.docs;
  // 삭제·수입 등으로 빈 페이지가 되어도 마지막으로 검사한 문서의 정렬값으로 이어갑니다.
  const result = (count: number, more: boolean) => {
    const last = more ? docs[count - 1] : undefined;
    const cursor = {
      nextAfterId: last?.id ?? null,
      ...(range ? { nextAfterDate: last?.get("accountingDate") ?? null, scanned: count } : {}),
    };
    if (pilot) return {
      kind: "device" as const, transactions, ...cursor, scanned: count, sealedKeys: sealFieldKeys(key, root.id, pilot, items),
    };
    return { kind: "ready" as const, transactions, ...cursor };
  };
  for (const [index, doc] of docs.entries()) {
    const stored = doc.data();
    if (stored.deletedAt !== undefined || stored.lifecycleState === "deleted" || stored.lifecycleState === "superseded" ||
        (transactionType !== "all" && (stored.transactionType || "expense") !== transactionType) || typeof stored.accountingDate !== "string" ||
        stored.accountingDate < "0001-01-01" || stored.accountingDate > "9999-12-31") continue;
    const path = doc.ref.path;
    const device = pilot && deviceTransaction(root.id, path, stored);
    const row = device ? { id: doc.id, data: device.data, fields: device.fields } : {
      id: doc.id, data: transactionData(decodeProtectedDocument(key, root.id, path, stored)),
      ...(range ? { digest: ledgerDigest(stored.privateFieldsV1) } : {}),
    };
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
    // 16바이트 salt의 base64(24자)가 32바이트 키(44자)로 바뀐 뒤 봉투 전체가 다시 base64가 됩니다.
    if (device) keyBytes += JSON.stringify(device.salts).length + 20 * Object.keys(device.salts).length + 1;
    if (bytes + (pilot ? 4 * Math.ceil(keyBytes / 3) : 0) > MAX_ROW_BYTES) {
      if (index === 0) throw new Error("SEARCH_ROW_TOO_LARGE");
      return result(index, true);
    }
    transactions.push(row);
    if (device) items.push({ path, fields: device.salts });
  }
  return result(docs.length, docs.length === limit);
}
