import { FieldPath, type DocumentData, type DocumentReference } from "firebase-admin/firestore";
import type { DevicePilotKey } from "./devicePilot";
import { CompactLedger, type CompactOptions } from "./compactLedger";
import { decodeProtectedDocument, sealFieldKeys } from "./fieldCipher";
import { fieldPrefix } from "./deviceCaptureFields";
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
  root: DocumentReference, pendingKey: Promise<Buffer | undefined> | "local",
  transactionType: "expense" | "income" | "all", afterId?: string, range?: LedgerRange, pilot?: DevicePilotKey,
  knownMonths?: Record<string, string>, gzipHeader = false,
  options: CompactOptions = {},
) {
  if (knownMonths && (!pilot || transactionType === "all")) throw new Error("PRIVATE_DEVICE_REQUIRED");
  if (pendingKey === "local" && !options.monthCache) throw new Error("PRIVATE_DEVICE_REQUIRED");
  if ((options.overview || options.monthCache) && (!knownMonths || (range && transactionType !== "expense") ||
      (options.overview && !range))) throw new Error("PRIVATE_DEVICE_REQUIRED");
  const compact = knownMonths && new CompactLedger(gzipHeader);
  let query = root.collection("ledgerTransactions").where("householdId", "==", root.id);
  // transactionType이 없는 이전 지출도 포함해야 합니다.
  if (transactionType === "income") query = query.where("transactionType", "==", "income");
  if (range) query = query.where("accountingDate", ">=", range.startDate)
    .where("accountingDate", "<=", range.endDate).orderBy("accountingDate");
  query = query.orderBy(FieldPath.documentId());
  if (afterId !== undefined) query = range ? query.startAfter(range.afterDate, afterId) : query.startAfter(afterId);
  const limit = pilot && !compact ? DEVICE_PAGE_SIZE : PAGE_SIZE;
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
    if (compact && pilot && knownMonths) {
      if (range && last && (typeof cursor.nextAfterDate !== "string" || cursor.nextAfterDate.length !== 10)) {
        throw new Error("PRIVATE_DATE_INVALID");
      }
      const format = key === "local" ? "ledger-compact-local-v1" : "ledger-compact-v1";
      const purpose = [format, transactionType, range?.startDate ?? null, range?.endDate ?? null,
        afterId ?? null, range?.afterDate ?? null, count, cursor.nextAfterId, cursor.nextAfterDate ?? null];
      return { kind: "compact" as const, ...cursor, scanned: count,
        ...compact.seal(key, root.id, pilot, purpose, knownMonths, options) };
    }
    if (key === "local") throw new Error("PRIVATE_DEVICE_REQUIRED");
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
    if (compact) {
      if (compact.append(doc.id, path, deviceTransaction(root.id, path, stored), MAX_ROW_BYTES)) continue;
      if (!index) throw new Error("SEARCH_ROW_TOO_LARGE");
      return result(index, true);
    }
    if (key === "local") throw new Error("PRIVATE_DEVICE_REQUIRED");
    const device = pilot && deviceTransaction(root.id, path, stored);
    const row = device ? { id: doc.id, data: device.data, fields: device.fields } : {
      id: doc.id, data: transactionData(decodeProtectedDocument(key, root.id, path, stored)),
      ...(range ? { digest: ledgerDigest(stored.privateFieldsV1) } : {}),
    };
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
    // 필드 접두사는 모두 32바이트 파생 키로 교체된 뒤 봉투 전체가 다시 base64가 됩니다.
    const salts = device && Object.fromEntries(Object.entries(device.bytes).map(([name, value]) =>
      [name, fieldPrefix(value).toString("base64")]));
    if (salts) keyBytes += JSON.stringify(salts).length + Object.values(salts).reduce((n, v) => n + 44 - v.length, 0) + 1;
    if (bytes + (pilot ? 4 * Math.ceil(keyBytes / 3) : 0) > MAX_ROW_BYTES) {
      if (index === 0) throw new Error("SEARCH_ROW_TOO_LARGE");
      return result(index, true);
    }
    transactions.push(row);
    if (salts) items.push({ path, fields: salts });
  }
  return result(docs.length, docs.length === limit);
}
