'use client';

import { memo, useMemo, useState } from 'react';
import type { ChartOptions } from 'chart.js';
import { Bar } from 'react-chartjs-2';
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp } from 'lucide-react';
import { getSeoulCalendarParts, formatLocalDate } from '@/lib/utils/date';
import type { AssetBalancePoint } from '@/features/reporting/assetBalanceHistory';
import { useChartMotion } from '@/components/common/useChartMotion';
import { trendTick } from '@/components/common/trendChart';
import { profitColor } from './assetDisplay';

function formatSignedAmount(value: number) {
  const prefix = value > 0 ? '+' : value < 0 ? '-' : '';
  return `${prefix}${Math.abs(value).toLocaleString()}원`;
}

function formatSignedRate(value: number | undefined) {
  if (value === undefined) return '—';
  const prefix = value > 0 ? '+' : value < 0 ? '-' : '';
  return `${prefix}${Math.abs(value).toFixed(2)}%`;
}

function AssetProfitChart({ sourceHistory }: {
  sourceHistory: readonly AssetBalancePoint[];
}) {
  const today = getSeoulCalendarParts();
  const chartMotion = useChartMotion();
  const [view, setView] = useState<'monthly' | 'daily'>('daily');
  const [year, setYear] = useState(today.year);
  const [month, setMonth] = useState(today.month);
  const [showProfitTable, setShowProfitTable] = useState(false);
  const endDate = useMemo(
    () => formatLocalDate(new Date(year, view === 'monthly' ? 12 : month, 0)),
    [year, month, view],
  );
  const displayHistory = useMemo(
    () => sourceHistory.filter(entry => entry.date <= endDate),
    [sourceHistory, endDate],
  );
  const rows = useMemo(() => {
    const count = view === 'monthly' ? 12 : new Date(year, month, 0).getDate();
    let cursor = 0;
    let baseline: AssetBalancePoint | undefined;
    return Array.from({ length: count }, (_, index) => {
      const start = formatLocalDate(new Date(year, view === 'monthly' ? index : month - 1, view === 'monthly' ? 1 : index + 1));
      const end = view === 'monthly' ? formatLocalDate(new Date(year, index + 1, 0)) : start;
      // History and periods are chronological, so consume the source once.
      // Repeated full-history filters made every day scan all earlier years.
      while (cursor < displayHistory.length && displayHistory[cursor].date < start) {
        baseline = displayHistory[cursor++];
      }
      const first = displayHistory[cursor]?.date <= end ? displayHistory[cursor] : undefined;
      const base = baseline?.balance ?? (first ? first.balance - first.changeAmount : undefined);
      let change: number | null = null;
      while (cursor < displayHistory.length && displayHistory[cursor].date <= end) {
        const entry = displayHistory[cursor++];
        change = (change ?? 0) + entry.changeAmount;
        baseline = entry;
      }
      // Missing observations remain NoData; an observed zero change is valid.
      return { label: (index + 1) + (view === 'monthly' ? '월' : '일'), change, rate: change !== null && base !== undefined && base !== 0 ? change / Math.abs(base) * 100 : undefined };
    });
  }, [displayHistory, view, year, month]);
  const move = (offset: number) => {
    if (view === 'monthly') setYear(value => value + offset);
    else { const value = new Date(year, month - 1 + offset, 1); setYear(value.getFullYear()); setMonth(value.getMonth() + 1); }
  };
  const chartData = useMemo(() => ({
    labels: rows.map(row => row.label),
    datasets: [{
      data: rows.map(row => row.change),
      backgroundColor: rows.map(row => (row.change ?? 0) < 0 ? '#6097ed' : '#ef6871'),
      hoverBackgroundColor: rows.map(row => (row.change ?? 0) < 0 ? '#3b82f6' : '#ef4444'),
      borderRadius: view === 'monthly' ? 5 : 3,
      maxBarThickness: 20,
    }],
  }), [rows, view]);
  const chartOptions = useMemo<ChartOptions<'bar'>>(() => ({
    ...chartMotion,
    responsive: true,
    maintainAspectRatio: false,
    interaction: { mode: 'x', intersect: false },
    plugins: {
      legend: { display: false },
      tooltip: {
        backgroundColor: '#14283f',
        padding: 11,
        cornerRadius: 10,
        titleColor: '#cbd9ec',
        titleFont: { size: 12, weight: 500 },
        bodyFont: { size: 13, weight: 600 },
        displayColors: false,
        filter: item => item.parsed.y !== null && item.parsed.y !== 0,
        callbacks: { label: item => formatSignedAmount(Number(item.raw)) },
      },
    },
    scales: {
      x: {
        border: { display: false },
        grid: { display: false },
        ticks: { maxRotation: 0, maxTicksLimit: view === 'monthly' ? 12 : 7, padding: 6, font: { size: 11 }, color: '#627488' },
      },
      y: {
        border: { display: false, dash: ({ tick }) => tick.value === 0 ? [] : [3, 4] },
        grid: { drawTicks: false, color: ({ tick }) => tick.value === 0 ? '#b1c1d0' : '#e2eaf1' },
        ticks: { color: '#627488', font: { size: 11 }, precision: 0, padding: 7, maxTicksLimit: 5, callback: trendTick },
      },
    },
  }), [chartMotion, view]);
  const tableRows = rows.filter(row => row.change !== null && (view === 'monthly' || row.change !== 0)).reverse();

  return (
    <section className="rounded-2xl bg-white p-4 text-[#192635] shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-[17px] font-bold tracking-tight">자산 변동 차트</h3>
        <div className="flex rounded-xl bg-[#eef3f6] p-[3px]">
          {(['monthly', 'daily'] as const).map(value => (
            <button
              key={value}
              type="button"
              aria-pressed={view === value}
              onClick={() => setView(value)}
              className={`min-h-10 rounded-[9px] px-3.5 text-[13px] font-semibold ${view === value ? 'bg-white text-[#076045] shadow-sm' : 'text-[#586b7c]'}`}
            >
              {value === 'monthly' ? '월별' : '일별'}
            </button>
          ))}
        </div>
      </div>

      <div className="mb-2 mt-1 flex items-center justify-center gap-1">
        <button type="button" aria-label="이전 변동 기간" onClick={() => move(-1)} className="rounded-lg p-3 text-[#126047] hover:bg-emerald-50">
          <ChevronLeft className="h-5 w-5" />
        </button>
        <span className="min-w-[100px] text-center text-base font-bold tabular-nums tracking-tight">
          {year}년{view === 'daily' ? ` ${month}월` : ''}
        </span>
        <button type="button" aria-label="다음 변동 기간" onClick={() => move(1)} className="rounded-lg p-3 text-[#126047] hover:bg-emerald-50">
          <ChevronRight className="h-5 w-5" />
        </button>
      </div>

      {rows.every(row => row.change === null) ? (
        <p className="py-8 text-center text-sm text-[#586b7c]">변동 데이터가 없습니다</p>
      ) : <>
        <div className="mb-2 h-[188px]">
          <Bar aria-label={view === 'monthly' ? '월별 자산 변동 차트' : '일별 자산 변동 차트'} data={chartData} options={chartOptions} />
        </div>
        <button
          type="button"
          aria-expanded={showProfitTable}
          onClick={() => setShowProfitTable(value => !value)}
          className="flex min-h-11 w-full items-center justify-between border-t border-[#e6edf1] pt-2 text-sm font-semibold text-[#354960] hover:text-[#126047]"
        >
          <span>{view === 'monthly' ? '월별 자산 변동' : '일별 자산 변동'}</span>
          {showProfitTable ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
        </button>
        {showProfitTable && (tableRows.length === 0 ? (
          <p className="py-4 text-center text-sm text-[#586b7c]">변동 내역이 없습니다</p>
        ) : (
          <table className="w-full text-right text-[13px] font-medium tabular-nums tracking-tight [overflow-wrap:anywhere]">
            <thead className="border-b border-[#e6edf1] text-xs text-[#586b7c]">
              <tr>
                <th scope="col" className="pb-2 text-left font-medium">{view === 'monthly' ? '월' : '일'}</th>
                <th scope="col" className="px-2 pb-2 font-medium">변동률</th>
                <th scope="col" className="pb-2 font-medium">변동액</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {tableRows.map(row => (
                <tr key={row.label} className={row.change ? profitColor(row.change) : ''}>
                  <th scope="row" className="whitespace-nowrap py-2.5 text-left font-medium text-[#586b7c]">{row.label}</th>
                  <td className="px-2">{formatSignedRate(row.rate)}</td>
                  <td className="font-semibold">{formatSignedAmount(row.change!)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ))}
      </>}
    </section>
  );
}

export default memo(AssetProfitChart);
