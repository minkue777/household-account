import { requireClientSessionScope } from '@/composition/clientSessionScope';
import { collection, db, getDocsFromServer, query, where, type DocumentData } from '@/platform/read-model/firestoreServerReadModel';

const DIVIDEND_COLLECTION = 'dividend_snapshots';
const DIVIDEND_EVENTS_COLLECTION = 'dividend_events';

export interface DividendSnapshotEventRecord {
  stockCode: string;
  stockName: string;
  recordDate?: string;
  paymentDate: string;
  status?: 'fixed' | 'paid';
  perShareAmount: number;
  quantity: number;
  totalAmount: number;
}

export interface DividendSnapshotData {
  monthlyData: number[];
  events: Record<string, DividendSnapshotEventRecord>;
}

export interface DividendEventRecord {
  id: string;
  eventId: string;
  householdId: string;
  stockCode: string;
  stockName: string;
  recordDate: string;
  paymentDate: string;
  paymentYear: number | null;
  perShareAmount: number;
  eligibleQuantity: number | null;
  totalAmount: number | null;
  status: string;
}

function createEmptyDividendMonthlyData() {
  return Array.from({ length: 12 }, () => 0);
}

function normalizeDividendSnapshotData(data?: DocumentData | null): DividendSnapshotData {
  const monthlyData = Array.isArray(data?.monthlyData)
    ? [...data.monthlyData, ...createEmptyDividendMonthlyData()].slice(0, 12).map((value) => {
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : 0;
      })
    : createEmptyDividendMonthlyData();

  const events = data?.events && typeof data.events === 'object' ? data.events : {};

  return {
    monthlyData,
    events,
  };
}

function mapDocToDividendEvent(id: string, data: DocumentData): DividendEventRecord {
  const paymentDate = String(data.paymentDate || '');
  const stockCode = String(data.stockCode || data.instrumentCode || '').trim().toUpperCase();

  return {
    id,
    eventId: typeof data.eventId === 'string' ? data.eventId : 'legacy-dividend:' + id,
    householdId: data.householdId,
    stockCode,
    stockName: data.stockName || data.instrumentName || stockCode,
    recordDate: String(data.recordDate || ''),
    paymentDate,
    paymentYear:
      typeof data.paymentYear === 'number'
        ? data.paymentYear
        : Number(paymentDate.slice(0, 4)) || null,
    perShareAmount: Number(data.perShareAmount || 0),
    eligibleQuantity: typeof data.eligibleQuantity === 'number' ? data.eligibleQuantity : null,
    totalAmount: typeof data.totalAmount === 'number' ? data.totalAmount : null,
    status: String(data.status || ''),
  };
}

/**
 * 연도별 배당금 스냅샷 조회
 */
export async function getDividendSnapshot(year: number): Promise<DividendSnapshotData | null> {
  const { householdId } = requireClientSessionScope();
  const docId = `${householdId}_${year}`;

  // 문서 ID 일치 조건은 해당 연도가 없으면 Rules가 403을 반환합니다.
  // 가구 범위로만 읽어야 빈 연도와 실제 권한 오류를 구분할 수 있습니다.
  const snapshot = await getDocsFromServer(query(
    collection(db, DIVIDEND_COLLECTION),
    where('householdId', '==', householdId),
  ));
  const yearlySnapshot = snapshot.docs.find(document => document.id === docId);
  return yearlySnapshot ? normalizeDividendSnapshotData(yearlySnapshot.data()) : null;
}

export async function getDividendEventsByYear(year: number): Promise<DividendEventRecord[]> {
  const { householdId } = requireClientSessionScope();

  const q = query(
    collection(db, DIVIDEND_EVENTS_COLLECTION),
    where('householdId', '==', householdId)
  );
  const snapshot = await getDocsFromServer(q);

  return snapshot.docs
    .map(doc => mapDocToDividendEvent(doc.id, doc.data()))
    .filter((event) => event.paymentYear === year)
    .sort(compareDividends);
}

function compareDividends(left: DividendEventRecord, right: DividendEventRecord) {
  return right.paymentDate.localeCompare(left.paymentDate) || left.stockName.localeCompare(right.stockName, 'ko');
}

export async function getProtectedDividendYear(householdId: string, year: number, assertCurrent: () => void) {
  const { getHouseholdQueryClient } = await import('@/composition/webQueryRuntime');
  let snapshot: DividendSnapshotData | null = null;
  const events: DividendEventRecord[] = [];
  const seen = new Set<string>();
  const cursors = new Set<string>();
  let afterId: string | undefined;
  while (true) {
    assertCurrent();
    const page = await getHouseholdQueryClient().execute('reporting.get-dividend-year.v1',
      afterId ? { year, afterId } : { year }, { householdId });
    assertCurrent();
    if (page.kind === 'fallback' && !afterId) return;
    if (page.kind !== 'ready' || page.householdId !== householdId || page.year !== year
      || !Array.isArray(page.events) || page.events.length > 5_000
      || (page.snapshot !== null && (afterId || !page.snapshot || !Array.isArray(page.snapshot.monthlyData)))) {
      throw new Error('STATISTICS_DIVIDEND_INVALID');
    }
    if (page.snapshot) snapshot = normalizeDividendSnapshotData(page.snapshot);
    for (const { id, data } of page.events) {
      const event = mapDocToDividendEvent(id, data);
      if (!id || id.includes('/') || event.householdId !== householdId || event.paymentYear !== year) {
        throw new Error('STATISTICS_DIVIDEND_INVALID');
      }
      if (seen.has(id)) throw new Error('STATISTICS_CURSOR_REPEATED');
      seen.add(id);
      events.push(event);
    }
    if (page.nextAfterId === null) return { snapshot, events: events.sort(compareDividends) };
    if (!page.nextAfterId || page.nextAfterId.includes('/') || cursors.has(page.nextAfterId)) {
      throw new Error('STATISTICS_CURSOR_INVALID');
    }
    cursors.add(page.nextAfterId);
    afterId = page.nextAfterId;
  }
}
