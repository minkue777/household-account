import { requireClientSessionScope } from '@/composition/clientSessionScope';
import { collection, db, getDocs, query, where, type DocumentData, type QueryDocumentSnapshot } from '@/platform/read-model/firestoreReadModel';

const DIVIDEND_COLLECTION = 'dividend_snapshots';
const DIVIDEND_EVENTS_COLLECTION = 'dividend_events';

export interface DividendSnapshotEventRecord {
  stockCode: string;
  stockName: string;
  paymentDate: string;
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

function mapDocToDividendEvent(docSnap: QueryDocumentSnapshot<DocumentData>): DividendEventRecord {
  const data = docSnap.data();
  const paymentDate = String(data.paymentDate || '');

  return {
    id: docSnap.id,
    eventId: typeof data.eventId === 'string' ? data.eventId : `legacy-dividend:${docSnap.id}`,
    householdId: data.householdId,
    stockCode: String(data.stockCode || '').trim().toUpperCase(),
    stockName: data.stockName || data.stockCode || '',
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

  // 없는 flat 문서의 get은 householdId를 확인할 수 없어 Rules가 거절합니다.
  // 가구 조건을 가진 조회는 실제 0건과 접근/통신 실패를 구분합니다.
  const snapshot = await getDocs(query(
    collection(db, DIVIDEND_COLLECTION),
    where('householdId', '==', householdId)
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
  const snapshot = await getDocs(q);

  return snapshot.docs
    .map(mapDocToDividendEvent)
    .filter((event) => event.paymentYear === year)
    .sort((left, right) => {
      if (left.paymentDate !== right.paymentDate) {
        return right.paymentDate.localeCompare(left.paymentDate);
      }

      return left.stockName.localeCompare(right.stockName, 'ko');
    });
}
