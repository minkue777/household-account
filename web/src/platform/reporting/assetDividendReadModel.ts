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
  return { allHoldings, snapshot, events };
}
