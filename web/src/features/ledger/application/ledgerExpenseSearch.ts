import { requireClientSessionScope, type ClientSessionScope } from '@/composition/clientSessionScope';
import { getMemberProtectionHint } from '@/platform/read-model/protectedHome';
import { deviceBindings, preparingDevice } from '@/platform/privacy/deviceBinding';
import type { Expense, TransactionType } from '@/types/expense';
import { compareLedgerTransactions } from '../domain/ledgerTransactionOrder';
import { createExpenseSearchMatcher } from '../domain/expenseSearchMatcher';
import { mapExpenseReadData } from './ledgerExpenseMapping';
import { isVisibleLedgerReadDocument } from './ledgerReadVisibility';
import type { LedgerReadTiming } from '@/platform/performance/ledgerReadTiming';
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
  transactionType?: TransactionType;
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

async function readProtectedSearch(
  scope: ClientSessionScope, token: symbol, transactionType: TransactionType, timing?: LedgerReadTiming,
): Promise<Expense[] | undefined> {
  if (timing) timing.source = 'server';
  const { getHouseholdQueryClient } = await import('@/composition/webQueryRuntime');
  const result: Expense[] = [];
  const cursors = new Set<string>();
  let afterId: string | undefined;
  while (true) {
    assertActiveExpenseSearchWindow(token);
    const start = performance.now();
    const page = await Promise.resolve(getHouseholdQueryClient().execute(
      'ledger.get-search-page.v1', afterId ? { transactionType, afterId } : { transactionType }, { householdId: scope.householdId }
    )).finally(() => timing?.page(start));
    assertActiveExpenseSearchWindow(token);
    // 보호 표시가 오래된 평문 가구만 첫 페이지에서 기존 조회로 돌아갑니다.
    if (page.kind === 'fallback' && !afterId) return undefined;
    if (page.kind !== 'ready' || !Array.isArray(page.transactions)) throw new ExpenseSearchFailure('SOURCE_UNAVAILABLE');
    for (const { id, data } of page.transactions) {
      if (typeof id !== 'string' || !id || id.includes('/') || data.householdId !== scope.householdId || !isVisibleLedgerReadDocument(data)
        || (data.transactionType || DEFAULT_TRANSACTION_TYPE) !== transactionType
        || typeof data.accountingDate !== 'string' || data.accountingDate < '0001-01-01' || data.accountingDate > '9999-12-31'
        || !Number.isSafeInteger(data.amountInWon ?? data.amount)) throw new ExpenseSearchFailure('SOURCE_UNAVAILABLE');
      result.push(mapExpenseReadData(id, data));
    }
    if (page.nextAfterId === null) return result.sort(compareLedgerTransactions);
    afterId = page.nextAfterId;
    if (typeof afterId !== 'string' || !afterId || afterId.includes('/') || cursors.has(afterId)) {
      throw new ExpenseSearchFailure('SOURCE_UNAVAILABLE');
    }
    cursors.add(afterId);
  }
}

function getExpenseSearchWindow(
  scope: ClientSessionScope, windowId: string, transactionType?: TransactionType, timing?: LedgerReadTiming,
): ExpenseSearchWindow {
  const key = searchSourceKey(scope, windowId);
  if (searchWindow?.key === key && (searchWindow.transactionType === transactionType
    || (!searchWindow.transactionType && transactionType === 'expense'))) return searchWindow;
  const token = Symbol(windowId);
  const source = (async () => {
    if (transactionType && (deviceBindings.has(scope) || preparingDevice(scope))) {
      const { readDeviceLedger } = await import('./deviceLedgerRead');
      const rows = await readDeviceLedger(scope, transactionType, () => assertActiveExpenseSearchWindow(token), undefined, timing);
      return rows.sort(compareLedgerTransactions);
    }
    if (transactionType && await getMemberProtectionHint(scope)) {
      const rows = await readProtectedSearch(scope, token, transactionType, timing);
      if (rows) return rows;
    }
    // Keep the additional SDK outside the first-home bundle. Only explicit
    // search preparation loads this server-only read boundary.
    const { collection, db, getDocsFromServer, limit, query, where, documentId, orderBy, startAfter } =
      await import('@/platform/read-model/firestoreServerReadModel');
    // Transport pages bound each request, not the user's search history. Publish
    // only the complete source and reuse it for all inputs in this open window.
    if (timing) timing.source = 'firestore';
    const result: Expense[] = [];
    const cursors = new Set<string>();
    let cursor: import('@/platform/read-model/firestoreServerReadModel').QueryDocumentSnapshot | undefined;
    while (true) {
      assertActiveExpenseSearchWindow(token);
      const start = performance.now();
      const snapshot = await getDocsFromServer(query(collection(db, 'households', scope.householdId, LEDGER_COLLECTION),
        where('householdId', '==', scope.householdId),
        ...(transactionType === 'income' ? [where('transactionType', '==', 'income')] : []),
        orderBy(documentId()),
        ...(cursor ? [startAfter(cursor)] : []),
        limit(SEARCH_SOURCE_PAGE_SIZE))).finally(() => timing?.page(start));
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
  searchWindow = { key, id: windowId, transactionType, token, source };
  return searchWindow;
}

/** Only an explicitly opened search prepares its source; ordinary home visits do not read it. */
export async function prepareExpenseSearchWindow(windowId: string, transactionType?: TransactionType, timing?: LedgerReadTiming): Promise<void> {
  await getExpenseSearchWindow(requireClientSessionScope(), windowId, transactionType, timing).source;
}
