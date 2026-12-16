'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeftRight } from 'lucide-react';
import { AssetWalletIcon } from '@/components/assets/assetIcons';
import WinterPageHeader from '@/components/WinterPageHeader';
import {
  Chart as ChartJS,
  type ChartData,
  type ChartOptions,
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  BarElement,
  Title,
  Tooltip,
  Legend,
  Filler,
} from 'chart.js';
import { Line } from 'react-chartjs-2';
import { ASSET_TYPE_CONFIG, type Asset, type AssetType } from '@/types/asset';
import { subscribeToAssets } from '@/lib/assetService';
import { useHousehold } from '@/contexts/HouseholdContext';
import { clearAssetTrend, createAssetTrendPlugin } from '@/components/assets/assetTrendChart';
import { trendFill, trendTick } from '@/components/common/trendChart';
import AssetProfitChart from '@/components/assets/AssetProfitChart';
import AssetDividendChart from '@/components/assets/AssetDividendChart';
import { getTodayLocalDate } from '@/lib/utils/date';
import { peekAssetStatisticsHistory, readAssetStatisticsHistory } from '@/platform/reporting/assetStatisticsReadModel';
import { resolveAssetStatisticsPeriod } from '@/features/reporting/statisticsPeriod';
import { withCurrentAssetBalance, type AssetBalancePoint } from '@/features/reporting/assetBalanceHistory';
import { sumSignedAssetBalances, sumSignedBalancesByAssetType } from '@/lib/assets/assetMath';
import { getClientSessionScope } from '@/composition/clientSessionScope';
import { assetStatisticsSessionKey, subscribeAssetStatisticsInvalidation } from '@/platform/reporting/assetStatisticsQueryCache';
import { useChartMotion } from '@/components/common/useChartMotion';
import { ANDROID_NATIVE_RESUME_EVENT } from '@/platform/android-host/androidLifecycleEvents';

ChartJS.register(
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  BarElement,
  Title,
  Tooltip,
  Legend,
  Filler
);

type PeriodType = '3M' | '6M' | '1Y' | 'ALL';
type TrendSeriesKey = 'all' | AssetType;
type ChartAsset = Pick<Asset, 'type' | 'currentBalance'>;
type ChartHistoryPoint = AssetBalancePoint & { assetId: string };

const EMPTY_ASSETS: ChartAsset[] = [];
const ASSET_TYPE_ORDER: AssetType[] = ['savings', 'stock', 'crypto', 'property', 'gold', 'loan'];

function sameChartHistory(previous: ChartHistoryPoint[] | undefined, next: ChartHistoryPoint[]): boolean {
  return previous?.length === next.length && previous.every((point, index) => {
    const updated = next[index];
    return point.assetId === updated.assetId && point.date === updated.date
      && point.balance === updated.balance && point.changeAmount === updated.changeAmount;
  });
}

function formatKoreanUnit(value: number): string {
  if (value === 0) {
    return '0';
  }

  const abs = Math.abs(value);
  const sign = value < 0 ? '-' : '';
  const eok = Math.floor(abs / 100000000);
  const man = Math.floor((abs % 100000000) / 10000);
  const rest = abs % 10000;
  const parts: string[] = [];

  if (eok > 0) parts.push(`${eok}억`);
  if (man > 0) parts.push(`${man}만`);
  if (rest > 0) parts.push(String(rest));

  return `${sign}${parts.join(' ')}`;
}

function buildCarriedSeries(
  dates: string[],
  entries: readonly AssetBalancePoint[],
  fallbackValue?: number
): Array<number | null> {
  if (entries.length === 0) {
    return dates.map((_, index) => (
      index === dates.length - 1 && fallbackValue !== undefined ? fallbackValue : null
    ));
  }

  // The chart axis is the sorted union of all selected series' dates.
  let index = 0;
  let lastValue: number | null = null;

  return dates.map((date) => {
    if (entries[index]?.date === date) {
      lastValue = entries[index].balance;
      index += 1;
    }

    return lastValue;
  });
}

function selectHistoryPeriod(
  history: readonly AssetBalancePoint[],
  startDate: string | undefined,
  endDate: string
): AssetBalancePoint[] {
  let baseline: AssetBalancePoint | undefined;
  const points: AssetBalancePoint[] = [];
  for (const point of history) {
    if (startDate && point.date < startDate) baseline = point;
    else if (point.date <= endDate) points.push(point);
  }
  if (baseline && startDate && points[0]?.date !== startDate) {
    points.unshift({ ...baseline, date: startDate, changeAmount: 0 });
  }
  return points;
}

export default function AssetStatsPage() {
  const chartMotion = useChartMotion();
  const {
    householdKey,
    isSessionVerified,
    remoteReadEpoch = 0,
    currentMember,
  } = useHousehold();
  const [assetRead, setAssetRead] = useState<{
    key: string;
    assets?: ChartAsset[];
    stockAccountIds?: ReadonlySet<string>;
    failed: boolean;
  }>({ key: '', failed: false });
  const [historyRead, setHistoryRead] = useState<{ key: string; history?: ChartHistoryPoint[]; failed: boolean }>({ key: '', failed: false });
  const [cacheRevision, setRevision] = useState(0);
  const [assetRetry, setAssetRetry] = useState(0);
  const [refreshRevision, setRefreshRevision] = useState(0);
  const pendingHistoryRead = useRef<{ key: string } | null>(null);
  const [selectedPeriod, setSelectedPeriod] = useState<PeriodType>('3M');
  const [financialOnly, setFinancialOnly] = useState(false);
  const [enabledSeries, setEnabledSeries] = useState<Set<TrendSeriesKey>>(new Set<TrendSeriesKey>(['all']));
  const trendPlugins = useMemo(() => [createAssetTrendPlugin()], []);
  const trendChartRef = useRef<ChartJS<'line', Array<number | null>, string> | null>(null);
  const selectedPeriodRange = useMemo(() => resolveAssetStatisticsPeriod(selectedPeriod), [selectedPeriod]);
  const sessionScope = getClientSessionScope();
  const actorKey = sessionScope ? assetStatisticsSessionKey(sessionScope) : null;
  const canRead = isSessionVerified && !!householdKey && sessionScope?.householdId === householdKey
    && (sessionScope.accessMode === 'administrator-readonly' || sessionScope.memberId === currentMember?.id);
  // 세션 전환과 캐시 무효화에 맞춰 같은 시점의 이력만 재사용합니다.
  const { sourceKey, revision, cachedHistory } = useMemo(() => ({
    sourceKey: JSON.stringify([actorKey, householdKey, currentMember?.id, remoteReadEpoch, selectedPeriodRange.endDate]),
    revision: cacheRevision,
    cachedHistory: canRead ? peekAssetStatisticsHistory(selectedPeriodRange.endDate, { cacheEpoch: remoteReadEpoch }) : undefined,
  }), [actorKey, householdKey, currentMember?.id, remoteReadEpoch, selectedPeriodRange.endDate, canRead, cacheRevision]);
  const currentAssetRead = assetRead.key === sourceKey ? assetRead : undefined;
  const activeAssets = currentAssetRead?.assets ?? EMPTY_ASSETS;
  const hasCurrentAssets = currentAssetRead?.assets !== undefined;
  const assetReadFailed = currentAssetRead?.failed ?? false;
  const currentHistoryRead = historyRead.key === sourceKey ? historyRead : undefined;
  const completeHistory = currentHistoryRead?.history ?? cachedHistory;
  const isCurrentSource = canRead && completeHistory !== undefined;
  const failed = canRead && (currentHistoryRead?.failed ?? false);

  // 이력·배당은 다시 읽되 현재 자산은 정상적인 실시간 구독이 계속 갱신합니다.
  const refreshStatistics = useCallback(() => {
    setRevision(value => value + 1);
    if (assetReadFailed) setAssetRetry(value => value + 1);
  }, [assetReadFailed]);
  useEffect(() => subscribeAssetStatisticsInvalidation(refreshStatistics), [refreshStatistics]);

  useEffect(() => {
    let active = true;
    setAssetRead(previous => previous.key === sourceKey
      ? { ...previous, failed: false } : { key: sourceKey, failed: false });
    if (!canRead) return undefined;

    try {
      // A projection's initial empty list or a failed subscription is not an
      // observed zero balance. Only confirmed source snapshots replace history.
      const unsubscribe = subscribeToAssets(() => {}, undefined, (nextAssets, metadata) => {
        if (active && !metadata.fromCache) {
          const assets = nextAssets.filter(asset => asset.isActive);
          const stockIds = assets.filter(asset => asset.type === 'stock').map(asset => asset.id);
          setAssetRead(previous => {
            const sameBalances = previous.key === sourceKey && previous.assets?.length === assets.length
              && previous.assets.every((asset, index) => asset.type === assets[index].type
                && asset.currentBalance === assets[index].currentBalance);
            const sameAccounts = previous.key === sourceKey && previous.stockAccountIds?.size === stockIds.length
              && stockIds.every(id => previous.stockAccountIds?.has(id));
            if (sameBalances && sameAccounts && !previous.failed) return previous;
            return {
              key: sourceKey,
              assets: sameBalances ? previous.assets : assets,
              stockAccountIds: sameAccounts ? previous.stockAccountIds : new Set(stockIds),
              failed: false,
            };
          });
        }
      }, () => { if (active) setAssetRead(previous => ({ ...previous, failed: true })); });
      return () => { active = false; unsubscribe(); };
    } catch (error) {
      setAssetRead(previous => ({ ...previous, failed: true }));
      console.error('자산 통계의 자산 목록을 불러오지 못했습니다.', error);
      return undefined;
    }
  }, [canRead, sourceKey, assetRetry]);

  useEffect(() => {
    if (!canRead) return;
    let active = true;
    const request = { key: sourceKey };
    pendingHistoryRead.current = request;
    setHistoryRead(previous => ({ key: sourceKey,
      history: previous.key === sourceKey ? previous.history ?? cachedHistory : cachedHistory,
      failed: false }));

    const fetchHistory = async () => {
      try {
        // Re-entry/resume keeps the complete chart visible while verifying it.
        // Period buttons only select this source; they never restart the read.
        const historyData = await readAssetStatisticsHistory(selectedPeriodRange.endDate, {
          cacheEpoch: remoteReadEpoch,
        });
        if (active) setHistoryRead(previous => {
          if (previous.key === sourceKey && !previous.failed && sameChartHistory(previous.history, historyData)) return previous;
          return { key: sourceKey, history: historyData, failed: false };
        });
      } catch (error) {
        if (active) setHistoryRead(previous => ({ ...previous, failed: true }));
        console.error('자산 통계 이력을 불러오지 못했습니다.', error);
      } finally {
        if (pendingHistoryRead.current === request) pendingHistoryRead.current = null;
      }
    };

    void fetchHistory();
    return () => { active = false; };
  }, [canRead, remoteReadEpoch, selectedPeriodRange.endDate, sourceKey, cachedHistory, refreshRevision, revision]);

  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === 'visible' && pendingHistoryRead.current?.key !== sourceKey) {
        setRefreshRevision(value => value + 1);
      }
    };
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    window.addEventListener('pageshow', refresh);
    window.addEventListener('online', refresh);
    window.addEventListener(ANDROID_NATIVE_RESUME_EVENT, refresh);
    return () => {
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('pageshow', refresh);
      window.removeEventListener('online', refresh);
      window.removeEventListener(ANDROID_NATIVE_RESUME_EVENT, refresh);
    };
  }, [sourceKey]);

  const visibleAssets = useMemo(
    () => financialOnly ? activeAssets.filter(asset => asset.type !== 'property' && asset.type !== 'loan') : activeAssets,
    [activeAssets, financialOnly]
  );
  const today = getTodayLocalDate();
  const snapshotType = financialOnly ? 'FINANCIAL' : 'TOTAL';
  const historyBySeries = useMemo(() => {
    const grouped = new Map<string, AssetBalancePoint[]>();
    for (const entry of completeHistory ?? []) {
      const points = grouped.get(entry.assetId);
      if (points) points.push(entry);
      else grouped.set(entry.assetId, [entry]);
    }
    return grouped;
  }, [completeHistory]);
  const latestRecordedTotal = historyBySeries.get(snapshotType)?.at(-1)?.balance;
  const totalAssets = hasCurrentAssets ? sumSignedAssetBalances(visibleAssets) : latestRecordedTotal;
  const typeTotals = useMemo(() => sumSignedBalancesByAssetType(visibleAssets), [visibleAssets]);
  const totalHistory = useMemo(() => withCurrentAssetBalance(
    historyBySeries.get(snapshotType) ?? [], hasCurrentAssets ? totalAssets : undefined, today,
  ), [historyBySeries, snapshotType, hasCurrentAssets, totalAssets, today]);
  const series = useMemo(() => {
    const availableTypes = ASSET_TYPE_ORDER.filter(type => !financialOnly || (type !== 'property' && type !== 'loan'));
    const definitions = [
      { key: 'all' as const, snapshotId: snapshotType, label: financialOnly ? '금융자산' : '전체',
        color: '#3B82F6', balance: totalAssets },
      ...availableTypes.map(type => ({ key: type, snapshotId: `TYPE_${type}`,
        label: ASSET_TYPE_CONFIG[type].label, color: ASSET_TYPE_CONFIG[type].color, balance: typeTotals[type] })),
    ];
    return definitions.map(({ snapshotId, ...definition }) => ({
      ...definition,
      history: definition.key === 'all' ? totalHistory
        : withCurrentAssetBalance(historyBySeries.get(snapshotId) ?? [], hasCurrentAssets ? definition.balance : undefined, today),
    }));
  }, [historyBySeries, financialOnly, hasCurrentAssets, snapshotType, today, totalAssets, totalHistory, typeTotals]);

  // 기준일과 오늘을 포함해 한 번이라도 잔액이 있었던 유형만 선택할 수 있습니다.
  const periodSeries = useMemo(() => series.map(item => ({
    ...item, points: selectHistoryPeriod(item.history, selectedPeriodRange.startDate, selectedPeriodRange.endDate),
  })).filter(item => item.key === 'all' || item.points.some(point => point.balance !== 0)),
  [series, selectedPeriodRange.startDate, selectedPeriodRange.endDate]);

  useEffect(() => {
    const allowedKeys = new Set(periodSeries.map(item => item.key));
    setEnabledSeries(previous => {
      const next = new Set(Array.from(previous).filter(key => allowedKeys.has(key)));
      if (next.size === 0) return new Set<TrendSeriesKey>(['all']);
      return next.size === previous.size ? previous : next;
    });
  }, [periodSeries]);

  const selectedSeries = useMemo(() => {
    const selected = periodSeries.filter(item => enabledSeries.has(item.key));
    return selected.length ? selected : [periodSeries[0]];
  }, [periodSeries, enabledSeries]);
  const periodTotals = periodSeries[0].points;
  const chartDates = useMemo(() => {
    const dates = new Set<string>();
    for (const item of selectedSeries) {
      for (const point of item.points) dates.add(point.date);
    }
    return dates.size ? Array.from(dates).sort() : [today];
  }, [selectedSeries, today]);

  const chartData = useMemo<ChartData<'line', Array<number | null>, string>>(() => ({
    labels: chartDates.map(date => {
      const [, month, day] = date.split('-').map(Number);
      return `${month}/${day}`;
    }),
    datasets: selectedSeries.map(item => {
      const isTotal = item.key === 'all';
      const shaded = isTotal || selectedSeries.length === 1;
      return {
        label: item.label,
        data: buildCarriedSeries(chartDates, item.points, item.balance),
        borderColor: item.color,
        backgroundColor: shaded ? trendFill : item.color,
        borderWidth: isTotal ? 2.75 : 2.25,
        fill: shaded ? 'start' : false,
        cubicInterpolationMode: 'monotone',
        spanGaps: true,
        pointRadius: chartDates.map((_, index) => index === chartDates.length - 1 ? 4.5 : chartDates.length <= 14 ? 3 : 0),
        pointBackgroundColor: item.color,
        pointBorderColor: '#fff',
        pointBorderWidth: 1.5,
        pointHoverRadius: 5.5,
        pointHoverBorderWidth: 2,
        pointHoverBorderColor: '#fff',
        pointHoverBackgroundColor: item.color,
      };
    }),
  }), [chartDates, selectedSeries]);

  const chartOptions = useMemo<ChartOptions<'line'>>(
    () => ({
      ...chartMotion,
      responsive: true,
      maintainAspectRatio: false,
      interaction: {
        mode: 'assetTrend',
        intersect: false,
      },
      layout: { padding: { top: 12, bottom: 0 } },
      plugins: {
        legend: { display: false },
        tooltip: {
          backgroundColor: '#14283f',
          cornerRadius: 10,
          padding: 12,
          caretSize: 5,
          caretPadding: 8,
          titleColor: '#cbd9ec',
          titleFont: { size: 12, weight: 500 },
          titleMarginBottom: 7,
          bodyFont: { size: 13, weight: 600 },
          bodySpacing: 6,
          boxWidth: 8,
          boxHeight: 8,
          boxPadding: 5,
          usePointStyle: true,
          callbacks: {
            title(items) {
              const [year, month, day] = chartDates[items[0].dataIndex].split('-').map(Number);
              return `${year}년 ${month}월 ${day}일`;
            },
            label: ({ dataset, parsed }) => `${dataset.label}  ${parsed.y === null ? '데이터 없음' : parsed.y.toLocaleString('ko-KR') + '원'}`,
            labelColor: ({ dataset }) => ({ backgroundColor: String(dataset.borderColor), borderColor: 'transparent', borderWidth: 0 }),
          },
        },
      },
      scales: {
        x: {
          offset: chartDates.length === 1,
          border: { display: false },
          grid: { display: false },
          afterBuildTicks(scale) {
            const ticks = scale.ticks;
            const count = Math.min(ticks.length, Math.max(2, Math.floor(scale.width / 55)));
            if (ticks.length > count) {
              scale.ticks = Array.from({ length: count }, (_, i) => ticks[Math.round(i * (ticks.length - 1) / (count - 1))]);
            }
          },
          ticks: {
            autoSkip: false, maxRotation: 0, color: '#627488', padding: 9, font: { size: 11 },
          },
        },
        y: {
          beginAtZero: false,
          grace: selectedSeries.length === 1 ? '18%' : 0,
          border: { display: false, dash: [3, 4] },
          grid: { color: '#e2eaf1', drawTicks: false },
          ticks: {
            precision: 0,
            color: '#627488',
            font: { size: 11 },
            padding: 7,
            maxTicksLimit: 5,
            callback: trendTick,
          },
        },
      },
      elements: {
        line: {
          borderCapStyle: 'round',
          borderJoinStyle: 'round',
        },
        point: {
          hitRadius: 10,
        },
      },
    }),
    [chartMotion, chartDates, selectedSeries.length]
  );

  const periodChange = periodTotals.length > 1
    ? periodTotals[periodTotals.length - 1].balance - periodTotals[0].balance
    : 0;

  const periodChangeRate = periodTotals.length > 1 && periodTotals[0].balance > 0
    ? (periodChange / periodTotals[0].balance) * 100
    : 0;

  const toggleSeries = (key: TrendSeriesKey) => {
    setEnabledSeries((prev) => {
      const next = new Set(prev);

      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }

      if (next.size === 0) {
        next.add('all');
      }

      return next;
    });
  };

  const clearTrendChartSelection = () => {
    const chart = trendChartRef.current;

    if (!chart) {
      return;
    }

    clearAssetTrend(chart);
    chart.update('none');
  };

  return (
    <main className="winter-page min-h-screen px-4 md:px-6 lg:px-8">
      <div className="mx-auto max-w-lg">
        <WinterPageHeader title="자산 통계" backTo="/assets" />

        <div className="space-y-6">
          {!isCurrentSource && !failed ? (
            <div role="status" className="py-12 text-center text-slate-400">불러오는 중...</div>
          ) : !isCurrentSource ? (
            <div role="alert" className="rounded-2xl border border-slate-100 bg-white p-5 shadow-sm">
              자산 통계를 불러오지 못했습니다.
              <button type="button" className="ml-3 underline" onClick={refreshStatistics}>다시 시도</button>
            </div>
          ) : (
            <>
              {assetReadFailed && <p role="alert" className="mb-3 text-sm text-red-600">현재 자산을 불러오지 못했습니다. <button onClick={() => setAssetRetry(value => value + 1)} className="underline">다시 시도</button></p>}
              {failed && (
                <p role="alert" className="text-xs text-slate-500">최신 자산 이력을 확인하지 못했습니다. 이전 내역을 표시합니다.
                  <button type="button" className="ml-2 underline" onClick={() => setRefreshRevision(value => value + 1)}>다시 시도</button>
                </p>
              )}
              <div className="winter-snowcap winter-summary">
                <div className="-my-2 flex items-center justify-between gap-2">
                  <p className="winter-summary-label">
                    <AssetWalletIcon />
                    {financialOnly ? '금융자산' : hasCurrentAssets ? '현재 총 자산' : '마지막 기록 자산'}
                  </p>
                  <button
                    type="button"
                    aria-pressed={financialOnly}
                    onClick={() => setFinancialOnly((prev) => !prev)}
                    className="flex min-h-10 items-center gap-1.5 text-[13px] font-semibold text-[#126047] underline decoration-emerald-800/25 underline-offset-4"
                  >
                    <ArrowLeftRight aria-hidden className="h-3.5 w-3.5" />
                    {financialOnly ? '금융자산' : '전체자산'}
                  </button>
                </div>
                {totalAssets === undefined ? <p className="text-sm text-slate-400">데이터가 없습니다</p> : <>
                  <p data-testid="asset-total" className="winter-total">{totalAssets.toLocaleString()}<span>원</span></p>
                  <p className="mt-0.5 text-[13px] text-slate-500">
                    ({formatKoreanUnit(totalAssets)}원)
                  </p>
                </>}
                {periodChange !== 0 && (
                  <p className={`mt-1.5 text-sm font-semibold ${periodChange > 0 ? 'text-red-500' : 'text-blue-500'}`}>
                    {periodChange > 0 ? '+' : ''}
                    {periodChange.toLocaleString()}원 ({periodChangeRate > 0 ? '+' : ''}
                    {periodChangeRate.toFixed(2)}%)
                  </p>
                )}
                <div className="winter-periods">
                  {(['3M', '6M', '1Y', 'ALL'] as const).map(period => (
                    <button
                      type="button"
                      key={period}
                      aria-pressed={selectedPeriod === period}
                      onClick={() => setSelectedPeriod(period)}
                    >
                      {{ '3M': '3개월', '6M': '6개월', '1Y': '1년', ALL: '전체 기간' }[period]}
                    </button>
                  ))}
                </div>
              </div>

              <div
                className="rounded-2xl bg-white p-4 shadow-sm"
                onClick={clearTrendChartSelection}
              >
                <h3 className="winter-trend-title">자산 추이</h3>

                <div className="trend-options">
                  {periodSeries.map(item => (
                    <button
                      type="button"
                      key={item.key}
                      aria-pressed={selectedSeries.includes(item)}
                      disabled={periodSeries.length === 1}
                      onClick={() => toggleSeries(item.key)}
                    >
                      <span aria-hidden style={{ backgroundColor: item.color }} />
                      {item.key === 'all' && !financialOnly ? '전체 자산' : item.label}
                    </button>
                  ))}
                </div>

                <div className="h-56 sm:h-72" onClick={(event) => event.stopPropagation()}>
                  {chartData.datasets.some((dataset) => dataset.data.some((value) => value !== null)) ? (
                    <Line ref={trendChartRef} aria-label="자산 추이" plugins={trendPlugins} data={chartData} options={chartOptions} />
                  ) : (
                    <div className="flex h-full items-center justify-center text-slate-400">
                      표시할 자산 데이터가 없습니다.
                    </div>
                  )}
                </div>
              </div>

              <AssetProfitChart
                key={`profit:${actorKey}:${remoteReadEpoch}`}
                sourceHistory={series[0].history}
              />

            </>
          )}
          {canRead && (
            <AssetDividendChart
              key={`dividend:${actorKey}:${remoteReadEpoch}`}
              visible={isCurrentSource}
              revision={revision}
              activeStockAccountIds={currentAssetRead?.stockAccountIds}
              accountReadFailed={assetReadFailed}
            />
          )}
        </div>
      </div>
    </main>
  );
}
