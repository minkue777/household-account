import { collection, db, orderBy, where, type DocumentData } from '@/platform/read-model/firestoreServerReadModel';
import { getMemberProtectionHint } from '@/platform/read-model/protectedHome';
import { readStatisticsPages } from './readStatisticsPages';
import { getClientSessionScope, requireClientSessionScope } from '@/composition/clientSessionScope';
import type { AssetHistoryEntry } from '@/types/asset';
import { assetStatisticsSessionKey, peekCachedAssetStatistics, readCachedAssetStatistics, type AssetStatisticsReadOptions } from './assetStatisticsQueryCache';

export function peekAssetStatisticsHistory(endDate: string, options?: AssetStatisticsReadOptions): AssetHistoryEntry[] | undefined {
  return peekCachedAssetStatistics(endDate, options)
    ?.map(entry => ({ ...entry }));
}

export async function readAssetStatisticsHistory(endDate: string, options?: AssetStatisticsReadOptions): Promise<AssetHistoryEntry[]> {
  const scope = requireClientSessionScope();
  const assertScope = () => {
    const active = getClientSessionScope();
    if (!active || assetStatisticsSessionKey(active) !== assetStatisticsSessionKey(scope)) throw new Error('STATISTICS_SESSION_CHANGED');
  };
  const result = await readCachedAssetStatistics(endDate, async assertCurrent => {
    const canonical: AssetHistoryEntry[] = [];
    const canonicalDates = new Set<string>();
    const previousBalances = new Map<string, number>();
    const decode = (id: string, data: DocumentData) => {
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
        canonical.push({ id: id + ':' + assetId, householdId: scope.householdId, assetId, balance,
          date: data.localDate, changeAmount: previousBalance === undefined ? 0 : balance - previousBalance, createdAt: new Date(0),
          ...(ownerKey ? { ownerKey, ownerDisplayName: typeof data.ownerDisplayNames?.[ownerKey] === 'string' ? data.ownerDisplayNames[ownerKey] : ownerKey } : {}),
        });
      }
    };
    const hint = getMemberProtectionHint(scope);
    if (hint && await hint && await readProtectedHistory(scope.householdId, endDate, assertCurrent, decode)) return canonical;
    await readStatisticsPages(
      collection(db, 'households', scope.householdId, 'assetSnapshots'),
      [where('localDate', '<=', endDate), orderBy('localDate', 'asc')],
      assertCurrent,
      document => decode(document.id, document.data()),
    );
    return canonical;
  }, options);
  assertScope();
  return result.map(entry => ({ ...entry }));
}

async function readProtectedHistory(
  householdId: string, endDate: string, assertCurrent: () => void, decode: (id: string, data: DocumentData) => void,
): Promise<boolean> {
  const { getHouseholdQueryClient } = await import('@/composition/webQueryRuntime');
  const seen = new Set<string>();
  let after: { afterDate: string; afterId: string } | undefined;
  let lastDate = '';
  while (true) {
    assertCurrent();
    const page = await getHouseholdQueryClient().execute('reporting.get-asset-history.v1',
      { endDate, ...after }, { householdId });
    assertCurrent();
    if (page.kind === 'fallback' && !after) return false;
    if (page.kind !== 'ready' || page.householdId !== householdId || !Array.isArray(page.rows)
      || page.rows.length > 5_000) throw new Error('STATISTICS_SNAPSHOT_INVALID');
    for (const { id, data } of page.rows) {
      if (!id || id.includes('/') || typeof data.localDate !== 'string' || data.localDate < lastDate
        || data.localDate > endDate) throw new Error('STATISTICS_SNAPSHOT_INVALID');
      if (seen.has(id)) throw new Error('STATISTICS_CURSOR_REPEATED');
      seen.add(id);
      if (seen.size >= 50_000) throw new Error('STATISTICS_PAGE_LIMIT_EXCEEDED');
      decode(id, data);
      lastDate = data.localDate;
    }
    const { nextAfterDate, nextAfterId } = page;
    if (nextAfterDate === null && nextAfterId === null) return true;
    if (!nextAfterId || nextAfterId !== page.rows.at(-1)?.id || nextAfterDate !== lastDate) {
      throw new Error('STATISTICS_CURSOR_INVALID');
    }
    after = { afterDate: nextAfterDate, afterId: nextAfterId };
  }
}
