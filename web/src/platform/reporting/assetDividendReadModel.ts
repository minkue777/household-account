import { getClientSessionScope } from '@/composition/clientSessionScope';
import { getAllStockHoldings } from '@/lib/assetService';
import {
  getDividendEventsByYear,
  getDividendSnapshot,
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
    if (!active || assetStatisticsSessionKey(active) !== actorKey) {
      throw new Error('STATISTICS_SESSION_CHANGED');
    }
  };
  assertCurrent();
  const [allHoldings, snapshot, events] = await Promise.all([
    getAllStockHoldings(),
    getDividendSnapshot(year),
    getDividendEventsByYear(year),
  ]).catch(error => {
    assertCurrent();
    throw error;
  });
  assertCurrent();
  return { allHoldings, snapshot, events };
}
