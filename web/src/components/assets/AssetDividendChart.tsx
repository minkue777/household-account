'use client';

import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type { ChartOptions } from 'chart.js';
import { Bar } from 'react-chartjs-2';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import { StockHolding } from '@/types/asset';
import type { DividendSnapshotEventRecord } from '@/platform/reporting/dividendRecords';
import {
  readAssetDividendStatistics,
  type AssetDividendStatistics,
} from '@/platform/reporting/assetDividendReadModel';
import ModalOverlay from '@/components/common/ModalOverlay';
import { getSeoulCalendarParts, getTodayLocalDate } from '@/lib/utils/date';
import { useChartMotion } from '@/components/common/useChartMotion';
import { subscribeVisibleResume } from '@/platform/interaction/subscribeVisibleResume';

interface DividendSnapshotEvent extends DividendSnapshotEventRecord {
  recordDate?: string;
  isEstimated?: boolean;
}

function isPaidDividend(event: DividendSnapshotEvent, today: string) {
  if (event.isEstimated) return false;
  // 지급 상태가 없는 이전 내역만 서울 날짜 기준으로 구분합니다.
  return event.status === undefined ? event.paymentDate <= today : event.status === 'paid';
}

function supportsDividendInfo(holding: StockHolding) {
  return (
    (holding.holdingType || 'stock') === 'stock' &&
    /^[A-Z0-9]+$/i.test((holding.stockCode || '').trim())
  );
}

interface AssetDividendChartProps {
  visible?: boolean;
  revision?: number;
  activeStockAccountIds: ReadonlySet<string> | undefined;
  accountReadFailed?: boolean;
}

function AssetDividendChart({
  visible = true, revision = 0, activeStockAccountIds, accountReadFailed = false,
}: AssetDividendChartProps) {
  const currentYear = getSeoulCalendarParts().year;
  const chartMotion = useChartMotion();
  const cardRef = useRef<HTMLDivElement>(null);
  const [dividendYear, setDividendYear] = useState(currentYear);
  const [retry, setRetry] = useState(0);
  const [dividendRead, setDividendRead] = useState<{ year: number; data?: AssetDividendStatistics; failed: boolean }>({ year: dividendYear, failed: false });
  const currentRead = dividendRead.year === dividendYear ? dividendRead : undefined;
  const data = currentRead?.data;
  const stockHoldings = useMemo(() => data?.allHoldings.filter(holding =>
    activeStockAccountIds?.has(holding.assetId) && supportsDividendInfo(holding)
  ) ?? [], [data, activeStockAccountIds]);
  const cachedDividendSnapshot = data?.snapshot ?? null;
  const dividendEvents = data?.events;
  const [selectedMonth, setSelectedMonth] = useState<number | null>(null);

  useEffect(() => {
    let isCancelled = false;
    let pending = false;
    const loadDividendData = async () => {
      if (pending) return;
      pending = true;
      setDividendRead(previous => previous.year === dividendYear
        ? { ...previous, failed: false } : { year: dividendYear, failed: false });

      try {
        const result = await readAssetDividendStatistics(dividendYear);

        if (isCancelled) {
          return;
        }

        setDividendRead(previous => ({ year: dividendYear, failed: false,
          data: previous.year === dividendYear && JSON.stringify(previous.data) === JSON.stringify(result) ? previous.data : result }));
      } catch (error) {
        if (!isCancelled) {
          setDividendRead(previous => ({ ...previous, failed: true }));
          console.error('배당금 현황 조회 오류:', error);
        }
      } finally {
        pending = false;
      }
    };

    void loadDividendData();
    const unsubscribe = subscribeVisibleResume(() => {
      if (cardRef.current) void loadDividendData();
    });

    return () => {
      isCancelled = true;
      unsubscribe();
    };
  }, [dividendYear, revision, retry]);

  const isCurrentYear = dividendYear === currentYear;
  const today = getTodayLocalDate();

  const holdingQuantityByCode = useMemo(() => {
    return stockHoldings.reduce<Record<string, number>>((accumulator, holding) => {
      const stockCode = holding.stockCode.trim().toUpperCase();
      accumulator[stockCode] = (accumulator[stockCode] || 0) + (holding.quantity || 0);
      return accumulator;
    }, {});
  }, [stockHoldings]);

  const upcoming = useMemo(() => {
    const confirmedEventKeys = new Set(
      Object.keys(cachedDividendSnapshot?.events || {})
    );
    return (dividendEvents ?? []).filter(event =>
      event.status === 'announced' && event.totalAmount === null
      && event.recordDate && event.recordDate >= today && event.perShareAmount > 0
      && !confirmedEventKeys.has(event.eventId)
    );
  }, [cachedDividendSnapshot?.events, dividendEvents, today]);
  const waitingForAccounts = activeStockAccountIds === undefined && upcoming.length > 0;
  const dividendFailed = currentRead?.failed || (waitingForAccounts && accountReadFailed);
  const canDisplay = !!data && !waitingForAccounts;
  const isDividendLoading = !canDisplay && !dividendFailed;

  const projectedDividendEvents = useMemo<DividendSnapshotEvent[]>(() => {
    return upcoming
      .filter(event => holdingQuantityByCode[event.stockCode] > 0)
      .map((event) => {
        const quantity = holdingQuantityByCode[event.stockCode] || 0;

        return {
          stockCode: event.stockCode,
          stockName: event.stockName,
          recordDate: event.recordDate,
          paymentDate: event.paymentDate,
          perShareAmount: event.perShareAmount,
          quantity,
          totalAmount: Math.round(event.perShareAmount * quantity),
          isEstimated: true,
        };
      });
  }, [upcoming, holdingQuantityByCode]);

  const monthlyDividendData = useMemo(() => {
    const months = Array.from({ length: 12 }, (_, index) => ({
      month: index + 1,
      dividend: cachedDividendSnapshot?.monthlyData[index] ?? 0,
      estimatedDividend: 0,
    }));
    for (const event of projectedDividendEvents) {
      const [year, month] = event.paymentDate.split('-').map(Number);
      const monthly = months[month - 1];
      if (year === dividendYear && monthly) {
        monthly.estimatedDividend += event.totalAmount;
      }
    }
    return months;
  }, [cachedDividendSnapshot, projectedDividendEvents, dividendYear]);

  const selectedMonthEvents = useMemo<DividendSnapshotEvent[]>(() => {
    if (!selectedMonth) {
      return [];
    }

    return [
      ...Object.values(cachedDividendSnapshot?.events || {}).map(event => ({ ...event, isEstimated: false })),
      ...projectedDividendEvents,
    ]
      .filter((event) => {
        const [year, month] = event.paymentDate.split('-').map(Number);
        return year === dividendYear && month === selectedMonth && event.quantity > 0;
      })
      .sort((left, right) => {
        if (left.paymentDate !== right.paymentDate) {
          return right.paymentDate.localeCompare(left.paymentDate);
        }

        if (left.isEstimated !== right.isEstimated) {
          return left.isEstimated ? 1 : -1;
        }

        return left.stockName.localeCompare(right.stockName, 'ko');
      });
  }, [cachedDividendSnapshot?.events, dividendYear, projectedDividendEvents, selectedMonth]);

  const dividendChartData = useMemo(
    () => ({
      labels: monthlyDividendData.map((item) => String(item.month)),
      datasets: [
        {
          label: '확정',
          data: monthlyDividendData.map((item) => item.dividend),
          backgroundColor: 'rgba(16, 185, 129, 0.8)',
          stack: 'dividend',
          borderRadius: 4,
        },
        {
          label: '예상',
          data: monthlyDividendData.map((item) => item.estimatedDividend),
          backgroundColor: 'rgba(16, 185, 129, 0.24)',
          borderColor: 'rgba(16, 185, 129, 0.55)',
          borderWidth: 1,
          stack: 'dividend',
          borderRadius: 4,
        },
      ],
    }),
    [monthlyDividendData]
  );

  const dividendChartOptions = useMemo<ChartOptions<'bar'>>(() => ({
    ...chartMotion,
    responsive: true,
    maintainAspectRatio: false,
    onClick: (_event: unknown, elements: Array<{ index: number }>) => {
      const firstElement = elements[0];
      if (!firstElement) {
        return;
      }

      const month = firstElement.index + 1;
      const selectedData = monthlyDividendData[firstElement.index];
      if (!selectedData || selectedData.dividend + selectedData.estimatedDividend <= 0) {
        return;
      }

      setSelectedMonth(month);
    },
    plugins: {
      legend: {
        display: false,
      },
      tooltip: {
        callbacks: {
          label(context: any) {
            return `${Math.round(Number(context.raw || 0)).toLocaleString()}원`;
          },
        },
      },
    },
    scales: {
      x: {
        stacked: true,
        grid: {
          display: false,
        },
        ticks: {
          maxRotation: 0,
          minRotation: 0,
          font: { size: 11 },
          color: '#627488',
        },
      },
      y: {
        stacked: true,
        suggestedMax: monthlyDividendData.every(item => !item.dividend && !item.estimatedDividend) ? 10_000 : undefined,
        grid: {
          color: '#edf1f4',
        },
        title: {
          display: true,
          text: '(만원)',
          font: { size: 11 },
          color: '#627488',
        },
        ticks: {
          color: '#627488',
          precision: 0,
          callback: value => Number(value) / 10_000,
        },
      },
    },
  }), [monthlyDividendData, chartMotion]);

  const annualDividend = monthlyDividendData.reduce(
    (sum, item) => sum + item.dividend + item.estimatedDividend,
    0
  );
  const selectedMonthLabel = selectedMonth ? `${selectedMonth}월` : '';
  const selectedMonthTotal = selectedMonthEvents.reduce((sum, event) => sum + event.totalAmount, 0);
  const dividendStatus = isDividendLoading ? '조회 중' : !canDisplay ? '조회 실패' : cachedDividendSnapshot === null && !dividendEvents?.length ? '데이터 없음' : null;
  const amountColor = isCurrentYear ? 'text-red-500' : 'text-[#126047]';

  if (!visible) return null;

  return (
    <>
      <div ref={cardRef} className="winter-holly rounded-2xl bg-white p-4 text-[#192635] shadow-sm">
        <h3 className="text-[17px] font-bold tracking-tight">배당금 현황</h3>

        <div className="my-2 flex items-center justify-center gap-2">
          <button
            type="button"
            aria-label="이전 배당 연도"
            onClick={() => {
              setDividendYear((year) => year - 1);
              setSelectedMonth(null);
            }}
            className="rounded-lg p-3 text-[#126047] hover:bg-emerald-50"
          >
            <ChevronLeft className="h-5 w-5" />
          </button>
          <span className="min-w-[100px] text-center text-[15px] font-semibold tabular-nums">
            {dividendYear}년
          </span>
          <button
            type="button"
            aria-label="다음 배당 연도"
            onClick={() => {
              setDividendYear((year) => year + 1);
              setSelectedMonth(null);
            }}
            className="rounded-lg p-3 text-[#126047] hover:bg-emerald-50"
          >
            <ChevronRight className="h-5 w-5" />
          </button>
        </div>

        <div className="mb-4 h-[180px]">
          {canDisplay && <Bar data={dividendChartData} options={dividendChartOptions} />}
        </div>

        <div className="flex flex-wrap items-baseline gap-x-2 border-t border-[#e6edf1] pt-3">
          <span className="text-sm font-semibold text-[#586b7c]">
            {isCurrentYear ? '올해 누적 배당금' : '연간 배당금'}
          </span>
          <span data-testid="annual-dividend" className={`ml-auto tabular-nums [overflow-wrap:anywhere] ${dividendStatus ? 'text-sm text-[#586b7c]' : `text-lg font-bold ${amountColor}`}`}>
            {dividendStatus ?? `${Math.round(annualDividend).toLocaleString()}원`}
          </span>
        </div>

        {isDividendLoading ? (
          <p className="mt-2 text-center text-xs text-[#586b7c]">
            배당금 정보를 불러오는 중입니다.
          </p>
        ) : dividendFailed ? (
          <p role="alert" className="mt-2 text-sm text-red-600">
            {canDisplay ? '최신 배당금을 확인하지 못했습니다. 이전 내역을 표시합니다.' : '배당금 정보를 불러오지 못했습니다.'}
            {currentRead?.failed && (
              <button type="button" className="ml-3 underline" onClick={() => setRetry(value => value + 1)}>다시 시도</button>
            )}
          </p>
        ) : annualDividend === 0 ? (
          <p className="mt-2 text-center text-xs text-[#586b7c]">
            {stockHoldings.length === 0
              ? '배당을 지원하는 국내 ETF 보유 종목이 없습니다'
              : '아직 저장된 배당 기록이 없습니다'}
          </p>
        ) : null}
      </div>

      {selectedMonth ? (
        <ModalOverlay onClose={() => setSelectedMonth(null)}>
          <div className="my-auto flex max-h-[85dvh] w-full max-w-xl flex-col overflow-hidden rounded-2xl bg-white shadow-xl">
            <div className="winter-dialog-header flex shrink-0 items-center gap-2 px-4 py-3 sm:px-5">
              <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-3">
                <h3 className="text-base font-semibold">{selectedMonthLabel} 배당금</h3>
                <span className="min-w-0 text-lg font-semibold tracking-tight [overflow-wrap:anywhere]">
                  {selectedMonthTotal.toLocaleString()}원
                </span>
              </div>
              <button
                type="button"
                onClick={() => setSelectedMonth(null)}
                aria-label="닫기"
                className="winter-dialog-icon shrink-0 rounded-lg p-2.5 transition-colors"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto px-4 sm:px-5">
              {selectedMonthEvents.length === 0 ? (
                <p className="py-12 text-center text-sm text-slate-400">
                  저장된 배당 상세 내역이 없습니다.
                </p>
              ) : (
                <ul className="divide-y divide-[#e6edf1] text-[#192635] tabular-nums [overflow-wrap:anywhere]">
                  {selectedMonthEvents.map((event, index) => (
                    <li
                      key={`${event.stockCode}_${event.paymentDate}_${event.perShareAmount}_${index}`}
                      className="py-4"
                    >
                      <div className="flex flex-wrap items-start gap-x-3 gap-y-1">
                        <div className="flex-[1_1_8rem]">
                          <p className="break-keep text-[15px] font-semibold tracking-tight">{event.stockName}</p>
                          <div className="mt-1 space-y-0.5 text-xs text-[#586b7c]">
                            <p>지급일 {event.paymentDate}</p>
                            {event.isEstimated && event.recordDate ? (
                              <p>기준일 {event.recordDate}</p>
                            ) : null}
                          </div>
                        </div>
                        <div className="ml-auto text-right">
                          <p className={`font-semibold normal-nums tracking-tight ${isPaidDividend(event, today) ? 'text-[#ce1f2d]' : 'text-[#d0575f]'}`}>
                            {event.totalAmount.toLocaleString()}원
                          </p>
                          <p className="mt-1 text-xs text-[#586b7c]">
                            {event.isEstimated ? '예상 배당금' : '배당금'}
                          </p>
                        </div>
                      </div>

                      <dl className="mt-3 flex flex-wrap justify-between gap-x-3 gap-y-1 text-[13px]">
                        <div className="flex items-baseline gap-2">
                          <dt className="shrink-0 text-[#586b7c]">주당 배당금</dt>
                          <dd className="font-medium">{event.perShareAmount.toLocaleString()}원</dd>
                        </div>
                        <div className="flex items-baseline gap-2">
                          <dt className="shrink-0 text-[#586b7c]">수량</dt>
                          <dd className="font-medium">{event.quantity.toLocaleString()}주</dd>
                        </div>
                      </dl>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </ModalOverlay>
      ) : null}
    </>
  );
}

export default memo(AssetDividendChart);
