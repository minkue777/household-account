import { getClientSessionScope } from '@/composition/clientSessionScope';
import { getAllStockHoldings } from '@/lib/assetService';
import { getMemberProtectionHint } from '@/platform/read-model/protectedHome';
import {
  getDividendEventsByYear,
  getDividendSnapshot,
  getProtectedDividendYear,
  type DividendEventRecord,
  type DividendSnapshotData,
} from './dividendRecords';
import type { StockHolding } from '@/types/asset';
import { assetStatisticsSessionKey } from './assetStatisticsQueryCache';

export interface AssetDividendStatistics {
  readonly allHoldings: StockHolding[];
  readonly snapshot: DividendSnapshotData | null;
  readonly events: DividendEventRecord[];
}

// 기기 정산은 이벤트를 먼저 확정하고 마지막 페이지에서 연간 집계를 저장합니다.
// 그 사이에는 이미 조회한 기준일 수량과 확정 금액으로 빠진 내역만 보충합니다.
function includeConfirmedDividends(
  year: number, snapshot: DividendSnapshotData | null, events: DividendEventRecord[],
): DividendSnapshotData | null {
  const confirmed = new Map(Object.entries(snapshot?.events ?? {}));
  const monthlyData: number[] = snapshot ? [...snapshot.monthlyData] : Array(12).fill(0);
  const itemized = Array<number>(12).fill(0);
  confirmed.forEach(event => {
    const month = Number(event.paymentDate?.slice(5, 7)) - 1;
    if (month >= 0 && month < 12) itemized[month] += event.totalAmount;
  });
  let changed = false;
  for (const event of events) {
    const { eventId, status, paymentDate, eligibleQuantity, totalAmount } = event;
    if (!eventId || confirmed.has(eventId) || (status !== 'fixed' && status !== 'paid') ||
        !paymentDate.startsWith(year + '-') || !/^\d{4}-\d{2}-\d{2}$/.test(paymentDate) ||
        eligibleQuantity === null || !Number.isFinite(eligibleQuantity) || eligibleQuantity <= 0 ||
        totalAmount === null || !Number.isFinite(totalAmount) || totalAmount <= 0) continue;
    const month = Number(paymentDate.slice(5, 7)) - 1;
    if (!Number.isInteger(month) || month < 0 || month >= 12) continue;
    // 상세 없이 합계만 있는 구형 자료에는 같은 배당이 이미 포함됐을 수 있습니다.
    if (snapshot && snapshot.monthlyData[month] !== itemized[month]) continue;
    confirmed.set(eventId, {
      stockCode: event.stockCode, stockName: event.stockName, recordDate: event.recordDate, paymentDate, status,
      perShareAmount: event.perShareAmount, quantity: eligibleQuantity, totalAmount,
    });
    monthlyData[month] += totalAmount;
    changed = true;
  }
  return changed ? { monthlyData, events: Object.fromEntries(confirmed) } : snapshot;
}

/** All independent dividend inputs must complete for the same verified actor. */
export async function readAssetDividendStatistics(
  year: number,
): Promise<AssetDividendStatistics> {
  const scope = getClientSessionScope();
  if (!scope) throw new Error('STATISTICS_SESSION_CHANGED');
  const actorKey = assetStatisticsSessionKey(scope);
  const assertCurrent = () => {
    const active = getClientSessionScope();
    if (active !== scope || assetStatisticsSessionKey(active) !== actorKey) {
      throw new Error('STATISTICS_SESSION_CHANGED');
    }
  };
  assertCurrent();
  const readYear = async () => {
    const hint = getMemberProtectionHint(scope);
    if (hint && await hint) {
      const yearData = await getProtectedDividendYear(scope.householdId, year, assertCurrent);
      if (yearData) return yearData;
    }
    assertCurrent();
    const [snapshot, events] = await Promise.all([getDividendSnapshot(year), getDividendEventsByYear(year)]);
    return { snapshot, events };
  };
  const [allHoldings, { snapshot, events }] = await Promise.all([
    getAllStockHoldings(), readYear(),
  ]).catch(error => {
    assertCurrent();
    throw error;
  });
  assertCurrent();
  return { allHoldings, snapshot: includeConfirmedDividends(year, snapshot, events), events };
}
