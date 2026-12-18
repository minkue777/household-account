import {
  documentId, getDocsFromServer, limit, orderBy, query, startAfter,
  type DocumentData, type Query, type QueryConstraint, type QueryDocumentSnapshot,
} from '@/platform/read-model/firestoreServerReadModel';

import type { LedgerReadTiming } from '@/platform/performance/ledgerReadTiming';

const PAGE_SIZE = 5_000;
const MAX_PAGES = 10;

/** 5만 건 내에서 마지막 페이지까지 확인한 통계만 반환합니다. */
export async function readStatisticsPages(
  source: Query<DocumentData>,
  constraints: QueryConstraint[],
  assertCurrent: () => void,
  consume: (document: QueryDocumentSnapshot<DocumentData>) => void,
  onReadError?: (error: unknown) => void,
  timing?: LedgerReadTiming,
): Promise<void> {
  const seen = new Set<string>();
  let cursor: QueryDocumentSnapshot<DocumentData> | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    assertCurrent();
    const request = query(source, ...constraints, orderBy(documentId(), 'asc'),
      ...(cursor ? [startAfter(cursor)] : []), limit(PAGE_SIZE));
    const started = performance.now();
    const { docs } = await getDocsFromServer(request).catch((error: unknown) => {
      assertCurrent();
      onReadError?.(error);
      throw error;
    }).finally(() => timing?.page(started));
    assertCurrent();
    for (const document of docs) {
      if (seen.has(document.id)) throw new Error('STATISTICS_CURSOR_REPEATED');
      seen.add(document.id);
      consume(document);
    }
    if (docs.length < PAGE_SIZE) return;
    cursor = docs[docs.length - 1];
  }
  throw new Error('STATISTICS_PAGE_LIMIT_EXCEEDED');
}
