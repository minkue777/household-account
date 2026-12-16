import { requireClientSessionScope, type ClientSessionScope } from '@/composition/clientSessionScope';
import type { Expense, TransactionType } from '@/types/expense';
import { compareLedgerTransactions } from '../domain/ledgerTransactionOrder';
import { createExpenseSearchMatcher } from '../domain/expenseSearchMatcher';
import { mapExpenseReadData } from './ledgerExpenseMapping';
import { isVisibleLedgerReadDocument } from './ledgerReadVisibility';
import {
  LEDGER_COLLECTION, DEFAULT_TRANSACTION_TYPE, matchesTransactionType, type ExpenseQueryOptions,
} from './ledgerExpenseReads';

const SEARCH_SOURCE_PAGE_SIZE = 5_000;

export class ExpenseSearchFailure extends Error {
  constructor(readonly code: 'SOURCE_WINDOW_CHANGED' | 'SOURCE_UNAVAILABLE') {
    super(code === 'SOURCE_WINDOW_CHANGED' ? '검색 중 세션이 변경되었거나 검색 조건이 변경되었습니다. 다시 검색해 주세요.' : '검색 결과를 불러오지 못했습니다.');
  }
}

interface ExpenseSearchWindow {
  key: string;
  id: string;
  incomeOnly: boolean;
  token: symbol;
  source: Promise<Expense[]>;
}

let searchWindowSequence = 0;
let searchWindow: ExpenseSearchWindow | undefined;

export async function searchExpenses(
  keyword: string,
  options: ExpenseQueryOptions & { sourceWindow?: string; isCurrent?: () => boolean } = { transactionType: DEFAULT_TRANSACTION_TYPE }
): Promise<Expense[]> {
  if (!keyword.trim()) return [];
  const scope = requireClientSessionScope();
  const windowId = options.sourceWindow ?? `search-window-${++searchWindowSequence}`;
  const { source: sourcePromise, token } = getExpenseSearchWindow(scope, windowId, options.transactionType);
  let source: Expense[];
  try {
    source = await sourcePromise;
    assertActiveExpenseSearchWindow(token);
  } catch (error) {
    // A failed preparation is reported once without a hidden retry. Never
    // invalidate a newer window when an earlier request finishes or fails.
    if (searchWindow?.token === token) searchWindow = undefined;
    throw error;
  }
  // 느린 첫 조회를 여러 검색어가 공유합니다. 폐기된 입력은 전체 원장을 다시 훑지 않습니다.
  if (options.isCurrent && !options.isCurrent()) return [];
  const matchesSearch = createExpenseSearchMatcher(keyword);
  return source.filter(expense => matchesTransactionType(expense, options.transactionType) && matchesSearch(expense));
}

export function closeExpenseSearchWindow(windowId: string): void {
  if (searchWindow?.id === windowId) searchWindow = undefined;
}

function searchSourceKey(scope: ClientSessionScope, windowId: string): string {
  return JSON.stringify([scope.principalUid, scope.sessionGeneration, scope.householdId,
    scope.memberId, scope.accessMode ?? 'member', windowId]);
}

function assertActiveExpenseSearchWindow(token: symbol): void {
  let scope: ClientSessionScope;
  try {
    scope = requireClientSessionScope();
  } catch {
    throw new ExpenseSearchFailure('SOURCE_WINDOW_CHANGED');
  }
  if (!searchWindow || searchWindow.token !== token
    || searchWindow.key !== searchSourceKey(scope, searchWindow.id)) {
    throw new ExpenseSearchFailure('SOURCE_WINDOW_CHANGED');
  }
}

function getExpenseSearchWindow(
  scope: ClientSessionScope, windowId: string, transactionType?: TransactionType
): ExpenseSearchWindow {
  const key = searchSourceKey(scope, windowId);
  const incomeOnly = transactionType === 'income';
  if (searchWindow?.key === key && searchWindow.incomeOnly === incomeOnly) return searchWindow;
  const token = Symbol(windowId);
  const source = (async () => {
    // Keep the additional SDK outside the first-home bundle. Only explicit
    // search preparation loads this server-only read boundary.
    const { collection, db, getDocsFromServer, limit, query, where, documentId, orderBy, startAfter } =
      await import('@/platform/read-model/firestoreServerReadModel');
    // Transport pages bound each request, not the user's search history. Publish
    // only the complete source and reuse it for all inputs in this open window.
    const result: Expense[] = [];
    const cursors = new Set<string>();
    let cursor: import('@/platform/read-model/firestoreServerReadModel').QueryDocumentSnapshot | undefined;
    while (true) {
      assertActiveExpenseSearchWindow(token);
      const snapshot = await getDocsFromServer(query(collection(db, 'households', scope.householdId, LEDGER_COLLECTION),
        where('householdId', '==', scope.householdId),
        ...(incomeOnly ? [where('transactionType', '==', 'income')] : []),
        orderBy(documentId()),
        ...(cursor ? [startAfter(cursor)] : []),
        limit(SEARCH_SOURCE_PAGE_SIZE)));
      assertActiveExpenseSearchWindow(token);
      const documents = snapshot.docs;
      for (const document of documents) {
        const data = document.data();
        if (typeof data.accountingDate === 'string' && data.accountingDate >= '0001-01-01' && data.accountingDate <= '9999-12-31'
          && isVisibleLedgerReadDocument(data)) result.push(mapExpenseReadData(document.id, data));
      }
      if (documents.length < SEARCH_SOURCE_PAGE_SIZE) break;
      cursor = documents[documents.length - 1];
      if (cursors.has(cursor.id)) throw new ExpenseSearchFailure('SOURCE_UNAVAILABLE');
      cursors.add(cursor.id);
    }
    return result.sort(compareLedgerTransactions);
  })().catch(error => {
    throw error instanceof ExpenseSearchFailure ? error : new ExpenseSearchFailure('SOURCE_UNAVAILABLE');
  });
  searchWindow = { key, id: windowId, incomeOnly, token, source };
  return searchWindow;
}

/** Only an explicitly opened search prepares its source; ordinary home visits do not read it. */
export async function prepareExpenseSearchWindow(windowId: string, transactionType?: TransactionType): Promise<void> {
  await getExpenseSearchWindow(requireClientSessionScope(), windowId, transactionType).source;
}
