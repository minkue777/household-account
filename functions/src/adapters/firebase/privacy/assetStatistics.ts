import { FieldPath, type DocumentData, type DocumentReference, type QueryDocumentSnapshot } from "firebase-admin/firestore";
import { decodeProtectedDocument } from "./fieldCipher";
import { privateFieldNames, privacyHouseholdId } from "./fieldPolicy";
import { pick } from "./ledgerDisplay";

export type AssetStatisticsRequest =
  | { kind: "history"; endDate: string; afterDate?: string; afterId?: string }
  | { kind: "dividends"; year: number; afterId?: string };

const PAGE_SIZE = 5_000;
const MAX_ROW_BYTES = 8_000_000 - 16_384;

// 연간 합계와 커서도 응답 한도에 포함합니다. 제외된 연도의 문서도 커서는 전진합니다.
function pageRows(
  docs: QueryDocumentSnapshot[], bytes: number, project: (doc: QueryDocumentSnapshot) => DocumentData | undefined,
) {
  const rows: Array<{ id: string; data: DocumentData }> = [];
  for (const [index, doc] of docs.entries()) {
    const data = project(doc);
    if (!data) continue;
    const row = { id: doc.id, data };
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
    if (bytes > MAX_ROW_BYTES) {
      if (index === 0) throw new Error("STATISTICS_ROW_TOO_LARGE");
      return { rows, last: docs[index - 1] };
    }
    rows.push(row);
  }
  return { rows, last: docs.length === PAGE_SIZE ? docs.at(-1) : undefined };
}

const eventFields = [
  "eventId", "householdId", "stockCode", "stockName", "instrumentCode", "instrumentName", "recordDate", "paymentDate", "paymentYear",
  "perShareAmount", "eligibleQuantity", "totalAmount", "status",
];

function annualView(data: DocumentData) {
  const fields = ["stockCode", "stockName", "recordDate", "paymentDate", "status", "perShareAmount", "quantity", "totalAmount"];
  return {
    monthlyData: Array.isArray(data.monthlyData) ? data.monthlyData.slice(0, 12) : [],
    events: Object.fromEntries(Object.entries<DocumentData>(data.events ?? {})
      .map(([id, event]) => [id, pick(event, fields)])),
  };
}

export async function readProtectedAssetStatistics(
  root: DocumentReference, pendingKey: Promise<Buffer | undefined>, request: AssetStatisticsRequest,
) {
  const householdId = root.id;
  if (request.kind === "history") {
    let query = root.collection("assetSnapshots").where("localDate", "<=", request.endDate)
      .orderBy("localDate").orderBy(FieldPath.documentId())
      .select("householdId", "localDate", "ownerDisplayNames", "privateHouseholdIdV1", "privateFieldsV1",
        "total", "financial", "byType", "byOwnerRefKey");
    if (request.afterId) query = query.startAfter(request.afterDate, request.afterId);
    const [key, history] = await Promise.all([pendingKey, query.limit(PAGE_SIZE).get()]);
    if (!key) throw new Error("PRIVATE_KEY_MISSING");
    const { rows, last } = pageRows(history.docs, 0, doc => {
      const { localDate, total, financial, byType, byOwnerRefKey, ownerDisplayNames } =
        decodeProtectedDocument(key, householdId, doc.ref.path, doc.data());
      return { localDate, total, financial, byType, byOwnerRefKey, ...(ownerDisplayNames ? { ownerDisplayNames } : {}) };
    });
    return {
      kind: "ready" as const, householdId, rows,
      nextAfterId: last?.id ?? null, nextAfterDate: last?.get("localDate") ?? null,
    };
  }

  const { year, afterId } = request;
  const db = root.firestore;
  // 보유 계좌와 산정 근거는 차트에 쓰지 않습니다. 평문 금액도 함께 선택해 혼재를 감지합니다.
  let query = db.collection("dividend_events").where("householdId", "==", householdId).orderBy(FieldPath.documentId())
    .select(...eventFields, "privateHouseholdIdV1", "privateFieldsV1.eligibleQuantity", "privateFieldsV1.totalAmount");
  if (afterId) query = query.startAfter(afterId);
  const [key, events, annual] = await Promise.all([
    pendingKey, query.limit(PAGE_SIZE).get(),
    afterId ? undefined : db.collection("dividend_snapshots").doc(householdId + "_" + year).get(),
  ]);
  if (!key) throw new Error("PRIVATE_KEY_MISSING");
  let snapshot = null;
  if (annual?.exists) {
    const stored = annual.data();
    if (!stored || stored.householdId !== householdId) throw new Error("PRIVATE_OWNER_MISMATCH");
    snapshot = annualView(decodeProtectedDocument(key, householdId, annual.ref.path, stored));
  }
  const bytes = Buffer.byteLength(JSON.stringify(snapshot));
  if (bytes > MAX_ROW_BYTES) throw new Error("STATISTICS_ROW_TOO_LARGE");
  const { rows, last } = pageRows(events.docs, bytes, doc => {
    const stored = doc.data();
    // 구형 이벤트에는 paymentYear가 없으므로 가구 범위 내 공개 날짜로 먼저 거릅니다.
    const paymentYear = typeof stored.paymentYear === "number"
      ? stored.paymentYear : Number(String(stored.paymentDate || "").slice(0, 4));
    if (paymentYear !== year) return;
    // 수량이 확정되기 전의 공시에는 선택한 암호문 없이 소유자 표시만 남을 수 있습니다.
    const publicOnly = !("privateFieldsV1" in stored) && !privateFieldNames(doc.ref.path, stored).length
      && privacyHouseholdId(doc.ref.path, stored) === householdId;
    return pick(publicOnly ? stored : decodeProtectedDocument(key, householdId, doc.ref.path, stored), eventFields);
  });
  return { kind: "ready" as const, householdId, year, snapshot, events: rows, nextAfterId: last?.id ?? null };
}
