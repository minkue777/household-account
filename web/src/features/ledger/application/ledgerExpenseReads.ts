import { subscribeWithInitialHomeRead } from '@/platform/read-model/initialHomeRead';
import {
  collection,
  doc,
  getDocFromServer,
  query,
  where,
  onSnapshot,
  getDocs,
  type QueryDocumentSnapshot,
  type QuerySnapshot,
  type DocumentData,
  db,
} from '@/platform/read-model/firestoreReadModel';
import type { QuerySnapshot as ServerQuerySnapshot } from '@/platform/read-model/firestoreServerReadModel';
import { initialLedgerDeadline, type InitialLedgerRows } from '@/platform/read-model/privateFieldSnapshots';
import type { Expense, TransactionType } from '@/types/expense';
import { ledgerOptimisticProjection } from '@/features/ledger/application/ledgerOptimisticProjection';
import { isVisibleLedgerReadDocument } from '@/features/ledger/application/ledgerReadVisibility';
import { getClientSessionScope, requireClientSessionScope, type ClientSessionScope } from '@/composition/clientSessionScope';
import { recordClientStartupTiming } from '@/platform/performance/clientStartupDiagnostics';
import { readProtectedLedgerRange } from './ledgerRangeRead';
import { mapDocToExpense, mapExpenseReadData } from './ledgerExpenseMapping';

export const LEDGER_COLLECTION = 'ledgerTransactions';
export const DEFAULT_TRANSACTION_TYPE: TransactionType = 'expense';

export interface ExpenseQueryOptions {
  transactionType?: TransactionType;
  onError?: (error: unknown) => void;
}

export function matchesTransactionType(
  expense: Expense,
  transactionType: TransactionType | undefined
): boolean {
  return !transactionType || (expense.transactionType || DEFAULT_TRANSACTION_TYPE) === transactionType;
}

/** 조회나 모듈 로딩을 기다린 작업은 시작한 세션에서만 저장합니다. */
export function getHouseholdId(expectedScope?: ClientSessionScope): string {
  const scope = requireClientSessionScope();
  if (expectedScope && scope !== expectedScope) throw new Error('세션이 변경되었습니다.');
  return scope.householdId;
}

/** 알림 편집 링크는 현재 달 목록과 무관하게 자기 가구의 한 건을 권위 조회합니다. */
export async function getExpenseForEdit(id: string): Promise<Expense | null> {
  const scope = requireClientSessionScope();
  const snapshot = await getDocFromServer(doc(db, 'households', scope.householdId, LEDGER_COLLECTION, id));
  getHouseholdId(scope);
  const data = snapshot.data();
  return data && data.householdId === scope.householdId && isVisibleLedgerReadDocument(data)
    ? mapExpenseReadData(snapshot.id, data) : null;
}

/**
 * 월별 분할 그룹의 모든 지출 조회
 */
export async function getSplitGroupExpenses(splitGroupId: string): Promise<Expense[]> {
  const householdId = getHouseholdId();

  const q = query(
    collection(db, 'households', householdId, LEDGER_COLLECTION),
    where('householdId', '==', householdId),
    where('splitGroupId', '==', splitGroupId)
  );

  const snapshot = await getDocs(q);
  return snapshot.docs
    .map(mapDocToExpense)
    .sort((a, b) => (a.splitIndex || 0) - (b.splitIndex || 0));
}

export async function readItemSplitVersions(householdId: string, sourceId: string) {
  const siblings = await getDocs(query(
    collection(db, 'households', householdId, LEDGER_COLLECTION),
    where('householdId', '==', householdId),
    where('derivedFromTransactionId', '==', sourceId)
  ));
  return Object.fromEntries(siblings.docs.flatMap(document => {
    const data = document.data();
    return isVisibleLedgerReadDocument(data)
      ? [[document.id, Number(data.aggregateVersion ?? 1)] as const]
      : [];
  }));
}

/** Each listener owns its source; the first accepted server event may follow ignored cache events. */
function createExpenseSnapshotReader(): (snapshot: QuerySnapshot<DocumentData>) => Expense[] {
  let current: Map<string, Expense> | undefined;
  return (snapshot) => {
    // 구독 내부 인덱스만 갱신합니다. 발행한 배열과 거래 객체는 고치지 않고,
    // 중간에 디코딩이 실패하면 인덱스 전체를 폐기해 다음 스냅샷으로 복구합니다.
    const next = current ?? new Map<string, Expense>();
    const put = (document: QueryDocumentSnapshot<DocumentData>) => {
      const data = document.data();
      if (isVisibleLedgerReadDocument(data)) next.set(document.id, mapExpenseReadData(document.id, data));
      else next.delete(document.id);
    };
    try {
      if (current === undefined) {
        snapshot.docs.forEach(put);
      } else {
        for (const change of snapshot.docChanges()) {
          if (change.type === 'removed') next.delete(change.doc.id);
          else put(change.doc);
        }
      }
    } catch (error) {
      current = undefined;
      throw error;
    }
    current = next;
    return Array.from(next.values());
  };
}

export function subscribeToExpenseProjection(
  callback: (expenses: Expense[]) => void,
  accept: (expense: Expense) => boolean
) {
  return ledgerOptimisticProjection.subscribe(callback, accept, getHouseholdId());
}

function monthRange(year: number, month: number) {
  const period = `${year}-${String(month).padStart(2, '0')}`;
  return { startDate: `${period}-01`, endDate: `${period}-31` };
}

function ledgerRangeQuery(householdId: string, startDate: string, endDate: string, transactionType?: TransactionType) {
  return query(
    collection(db, 'households', householdId, LEDGER_COLLECTION),
    where('householdId', '==', householdId),
    // 과거 지출에는 유형이 없을 수 있어 수입 전용 조회만 서버에서 제한합니다.
    ...(transactionType === 'income' ? [where('transactionType', '==', 'income')] : []),
    where('accountingDate', '>=', startDate),
    where('accountingDate', '<=', endDate)
  );
}

// 일반 SDK의 일회성 쿼리도 임시 Listen을 열어 홈 설정과 같은 구독 흐름에 참여합니다.
// 통합 조회를 쓰지 않는 첫 화면과 인접 월은 Lite로 읽고 선택한 달만 실시간으로 구독합니다.
async function readMonthlyLedger(householdId: string, startDate: string, endDate: string, initialHome?: ClientSessionScope) {
  const server = await import('@/platform/read-model/firestoreServerReadModel');
  return server.getDocsFromServer(server.query(
    server.collection(server.db, 'households', householdId, LEDGER_COLLECTION),
    server.where('householdId', '==', householdId),
    server.where('accountingDate', '>=', startDate),
    server.where('accountingDate', '<=', endDate),
  ), initialHome);
}

function visibleTransactions(snapshot: ServerQuerySnapshot): Expense[] {
  return snapshot.docs.flatMap(document => {
    const data = document.data();
    return isVisibleLedgerReadDocument(data) ? [mapExpenseReadData(document.id, data)] : [];
  });
}

// 같은 세션에서 방금 미리 읽은 월만 첫 서버 구독과 대조합니다. 월 이름만으로는 재사용하지 않습니다.
const prefetchedRows = new WeakMap<Expense[], { scope: ClientSessionScope; rows: InitialLedgerRows }>();

function consumePrefetch(scope: ClientSessionScope, transactions?: Expense[]) {
  if (!transactions) return;
  const saved = prefetchedRows.get(transactions);
  prefetchedRows.delete(transactions);
  if (saved?.scope === scope && initialLedgerDeadline(saved.rows) > Date.now()) return saved.rows;
}

/**
 * 특정 월의 지출과 수입을 하나의 실시간 원본으로 구독합니다.
 *
 * 화면의 거래 유형 전환은 이 원본을 다시 구독하지 않고 메모리에서 파생합니다.
 */
export function subscribeToMonthlyTransactions(
  year: number,
  month: number,
  callback: (transactions: Expense[]) => void,
  options: Pick<ExpenseQueryOptions, 'onError'> & { prefetched?: Expense[] } = {}
): () => void {
  const { onError } = options;
  const scope = requireClientSessionScope();
  const householdId = scope.householdId;
  let active = true;
  const { startDate, endDate } = monthRange(year, month);
  const projection = ledgerOptimisticProjection.subscribe(
    callback,
    expense => expense.date >= startDate && expense.date <= endDate,
    householdId,
    `transactions:${startDate}:${endDate}:all`
  );

  const q = ledgerRangeQuery(householdId, startDate, endDate);
  const readSnapshot = createExpenseSnapshotReader();
  let hasServerSnapshot = false;
  const unsubscribe = subscribeWithInitialHomeRead({
    source: 'ledger', scope,
    read: async home => home && home.month === startDate.slice(0, 7)
      ? home.transactions
      : readMonthlyLedger(householdId, startDate, endDate, scope),
    publish: snapshot => projection.publish(Array.isArray(snapshot)
      ? snapshot.map(row => mapExpenseReadData(row.id, row.data))
      : visibleTransactions(snapshot), 'server'),
    listen: initial => {
      recordClientStartupTiming('ledgerListenStarted');
      return onSnapshot(q, { includeMetadataChanges: true }, snapshot => {
        if (!active || getClientSessionScope() !== scope) return;
        if (!snapshot.metadata.fromCache) recordClientStartupTiming('ledgerServerSnapshotReceived');
        // Lite does not seed the watch cache or its incremental cursor.
        if (!hasServerSnapshot && snapshot.metadata.fromCache) return;
        hasServerSnapshot = true;
        projection.publish(readSnapshot(snapshot), snapshot.metadata?.fromCache === false ? 'server' : 'cache');
      }, error => { if (active && getClientSessionScope() === scope) onError?.(error); },
        initial ?? consumePrefetch(scope, options.prefetched) ?? 'server-first');
    },
  });

  return () => {
    active = false;
    unsubscribe();
    projection.dispose();
  };
}

/**
 * 인접 월 화면 전환을 위한 일회성 원장 조회입니다.
 *
 * listener를 유지하지 않으며 반환값은 현재 브라우저 세션의 메모리 힌트로만
 * 사용합니다. 해당 월을 실제로 선택하면 실시간 구독이 권위 서버 snapshot으로
 * 다시 수렴시킵니다.
 */
export async function readMonthlyTransactionsForPrefetch(
  year: number,
  month: number
): Promise<Expense[]> {
  const { startDate, endDate } = monthRange(year, month);
  const scope = requireClientSessionScope();
  const rows = await readProtectedLedgerRange(scope, startDate, endDate, 'all');
  if (!rows) return visibleTransactions(await readMonthlyLedger(getHouseholdId(scope), startDate, endDate));
  const transactions = rows.map(row => mapExpenseReadData(row.id, row.data));
  if (rows.length) {
    prefetchedRows.set(transactions, { scope, rows });
    setTimeout(() => prefetchedRows.delete(transactions), initialLedgerDeadline(rows) - Date.now());
  }
  return transactions;
}

/**
 * 기간별 지출 목록 실시간 구독
 */
export function subscribeToDateRangeExpenses(
  startDate: string,  // YYYY-MM-DD
  endDate: string,    // YYYY-MM-DD
  callback: (expenses: Expense[]) => void,
  options: ExpenseQueryOptions & { serverFirst?: boolean } = {}
): () => void {
  const scope = requireClientSessionScope();
  const householdId = scope.householdId;
  let active = true;
  const transactionType = options.transactionType ?? DEFAULT_TRANSACTION_TYPE;
  const projection = ledgerOptimisticProjection.subscribe(
    callback,
    (expense) =>
      expense.date >= startDate
      && expense.date <= endDate
      && matchesTransactionType(expense, transactionType),
    householdId,
    `transactions:${startDate}:${endDate}:${transactionType}`
  );

  const q = ledgerRangeQuery(householdId, startDate, endDate, transactionType);
  const readSnapshot = createExpenseSnapshotReader();
  let waitingForServer = options.serverFirst;
  const current = () => active && getClientSessionScope() === scope;
  const fail = (error: unknown) => { if (current()) options.onError?.(error); };
  let unsubscribe: (() => void) | undefined;
  function listen(rows?: InitialLedgerRows) {
    if (!current()) return;
    recordClientStartupTiming('yearSummaryListenStarted');
    unsubscribe = onSnapshot(q, { includeMetadataChanges: true }, (snapshot) => {
      if (!current()) return;
      recordClientStartupTiming('yearSummaryFirstSnapshotReceived');
      if (!snapshot.metadata.fromCache) recordClientStartupTiming('yearSummaryServerSnapshotReceived');
      // 월 원장의 일부 문서만 있는 초기 캐시로 연간 합계를 확정하지 않습니다.
      if (waitingForServer && snapshot.metadata.fromCache) return;
      waitingForServer = false;
      projection.publish(readSnapshot(snapshot), snapshot.metadata?.fromCache === false ? 'server' : 'cache');
    }, fail, rows ?? (options.serverFirst ? 'server-first' : undefined));
  }

  // 지출 구독에는 유형 없는 구형 거래와 수입도 포함됩니다. 같은 범위의 암호문을 모두 대조하고
  // 화면에는 기존 projection이 요청한 유형만 전달합니다.
  const initial = options.serverFirst && readProtectedLedgerRange(
    scope, startDate, endDate, transactionType === 'income' ? 'income' : 'all',
    () => { if (!current()) throw new Error('SESSION_CHANGED'); },
  );
  if (initial) {
    void initial.then(rows => {
      if (!current()) return;
      if (rows) projection.publish(rows.map(row => mapExpenseReadData(row.id, row.data)), 'server');
      listen(rows);
    }).catch(fail);
  } else listen();

  return () => {
    active = false;
    unsubscribe?.();
    projection.dispose();
  };
}
