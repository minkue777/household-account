import { collection, db, orderBy, where, type DocumentData, type QueryDocumentSnapshot } from '@/platform/read-model/firestoreServerReadModel';
import { readStatisticsPages } from './readStatisticsPages';
import { getClientSessionScope, requireClientSessionScope } from '@/composition/clientSessionScope';
import type { AssetHistoryEntry } from '@/types/asset';
import { assetStatisticsSessionKey, peekCachedAssetStatistics, readCachedAssetStatistics, type AssetStatisticsReadOptions } from './assetStatisticsQueryCache';

export function peekAssetStatisticsHistory(endDate: string, options?: AssetStatisticsReadOptions): AssetHistoryEntry[] | undefined {
  return peekCachedAssetStatistics(endDate, options)
    ?.map(entry => ({ ...entry }));
}

export async function readAssetStatisticsHistory(endDate: string, options?: AssetStatisticsReadOptions): Promise<AssetHistoryEntry[]> {
  const scope = { ...requireClientSessionScope() };
  const assertScope = () => {
    const active = getClientSessionScope();
    if (!active || assetStatisticsSessionKey(active) !== assetStatisticsSessionKey(scope)) throw new Error('STATISTICS_SESSION_CHANGED');
  };
  const result = await readCachedAssetStatistics(endDate, async assertCurrent => {
    const canonical: AssetHistoryEntry[] = [];
    const canonicalDates = new Set<string>();
    const previousBalances = new Map<string, number>();
    const decode = (document: QueryDocumentSnapshot<DocumentData>) => {
      const data = document.data();
      if (typeof data.localDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(data.localDate)
        || typeof data.total !== 'number' || !Number.isFinite(data.total)
        || typeof data.financial !== 'number' || !Number.isFinite(data.financial)
        || !data.byType || !data.byOwnerRefKey) throw new Error('STATISTICS_SNAPSHOT_INVALID');
      if (canonicalDates.has(data.localDate)) return;
      canonicalDates.add(data.localDate);
      const amounts: Array<[string, unknown]> = [['TOTAL', data.total], ['FINANCIAL', data.financial],
        ...Object.entries(data.byType).map<[string, unknown]>(([key, amount]) => ['TYPE_' + key, amount]),
        ...Object.entries(data.byOwnerRefKey).map<[string, unknown]>(([key, amount]) => ['OWNER_REF_' + key, amount])];
      // The query already orders daily snapshots. Sort only each day's small
      // dimension list, and calculate changes while decoding each document once.
      amounts.sort(([left], [right]) => left.localeCompare(right));
      for (const [assetId, balance] of amounts) {
        if (typeof assetId !== 'string' || typeof balance !== 'number' || !Number.isFinite(balance)) throw new Error('STATISTICS_SNAPSHOT_INVALID');
        const ownerKey = assetId.startsWith('OWNER_REF_') ? assetId.slice(10) : undefined;
        const previousBalance = previousBalances.get(assetId);
        previousBalances.set(assetId, balance);
        canonical.push({ id: document.id + ':' + assetId, householdId: scope.householdId, assetId, balance,
          date: data.localDate, changeAmount: previousBalance === undefined ? 0 : balance - previousBalance, createdAt: new Date(0),
          ...(ownerKey ? { ownerKey, ownerDisplayName: typeof data.ownerDisplayNames?.[ownerKey] === 'string' ? data.ownerDisplayNames[ownerKey] : ownerKey } : {}),
        });
      }
    };
    await readStatisticsPages(
      collection(db, 'households', scope.householdId, 'assetSnapshots'),
      [where('localDate', '<=', endDate), orderBy('localDate', 'asc')],
      assertCurrent,
      decode,
    );
    return canonical;
  }, options);
  assertScope();
  return result.map(entry => ({ ...entry }));
}
