import type * as firestore from "firebase-admin/firestore";

// 단일 필드 in / array-contains-any 쿼리는 한 번에 최대 30개의 ID를 받습니다.
export function lineageQueries(
  collection: firestore.CollectionReference,
  field: string,
  ids: readonly string[],
): firestore.Query[] {
  const array = field === "mergeLeafIds" || field === "captureLineageIds";
  const queries: firestore.Query[] = [];
  for (let offset = 0; offset < ids.length; offset += 30) {
    const chunk = ids.slice(offset, offset + 30);
    queries.push(chunk.length === 1
      ? collection.where(field, array ? "array-contains" : "==", chunk[0])
      : collection.where(field, array ? "array-contains-any" : "in", chunk));
  }
  return queries;
}
