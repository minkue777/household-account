'use client';

import { memo, useId, useMemo, useState } from 'react';
import {
  Chart as ChartJS,
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  Legend,
  Filler,
  type ChartData,
  type ChartOptions,
  type Plugin,
  type ScriptableContext,
} from 'chart.js';
import { Line } from 'react-chartjs-2';
import { trendFill, trendTick } from '@/components/common/trendChart';
import type { Expense } from '@/types/expense';
import { useCategoryContext } from '@/contexts/CategoryContext';
import { useChartMotion } from '@/components/common/useChartMotion';
import { categoryAccent } from '@/features/category-budget/categoryPalette';

ChartJS.register(
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  Legend,
  Filler
);

interface MonthlyTrendChartProps {
  expenses: Expense[];
  startDate: string;  // YYYY-MM-DD
  endDate: string;    // YYYY-MM-DD
  enabledCategories: Set<string>;
  onCategoryToggle: (categories: Set<string>) => void;
}

function MonthlyTrendChart({ expenses, startDate, endDate, enabledCategories, onCategoryToggle }: MonthlyTrendChartProps) {
  const { activeCategories } = useCategoryContext();
  const legendId = useId();
  const chartMotion = useChartMotion();
  const [selectedMonth, setSelectedMonth] = useState<number | null>(null);

  const months = useMemo(() => {
    const result: string[] = [];
    const start = new Date(startDate);
    const end = new Date(endDate);

    const current = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1));
    const endMonth = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), 1));

    while (current <= endMonth) {
      result.push(`${current.getUTCFullYear()}-${String(current.getUTCMonth() + 1).padStart(2, '0')}`);
      current.setUTCMonth(current.getUTCMonth() + 1);
    }

    return result;
  }, [startDate, endDate]);

  const series = useMemo(() => {
    const result = [
      { key: 'all', label: '전체', color: '#3B82F6', data: months.map(() => 0) },
      ...activeCategories.map(category => ({
        key: category.key,
        label: category.label,
        color: categoryAccent(category, activeCategories),
        data: months.map(() => 0),
      })),
    ];
    const monthIndices = new Map(months.map((month, index) => [month, index]));
    const categorySeries = new Map(result.slice(1).map(item => [item.key, item]));

    for (const expense of expenses) {
      const index = monthIndices.get(expense.date.substring(0, 7));
      if (index === undefined) continue;
      result[0].data[index] += expense.amount;
      const category = categorySeries.get(expense.category);
      if (category) category.data[index] += expense.amount;
    }
    return result;
  }, [expenses, months, activeCategories]);

  const selected = useMemo(() => series.filter(item => enabledCategories.has(item.key)), [series, enabledCategories]);
  const index = selectedMonth ?? months.length - 1;
  const [year, month] = months[index].split('-');
  const monthLabel = `${year}년 ${Number(month)}월`;
  // 전체에는 선택된 카테고리의 금액도 이미 포함됩니다.
  const includesTotal = enabledCategories.has('all');
  const sumAt = (i: number) => includesTotal ? series[0].data[i] : selected.reduce((sum, item) => sum + item.data[i], 0);
  const amount = sumAt(index);
  const change = index > 0 ? amount - sumAt(index - 1) : null;
  const scope = includesTotal ? '전체 지출' : selected.length === 1 ? selected[0].label : `선택 ${selected.length}개 합계`;

  const plugins = useMemo<Plugin<'line'>[]>(() => [{
    id: 'expenseMonth',
    afterEvent(chart, { inChartArea, replay }) {
      // 다시 그릴 때 재생되는 이전 포인터 이벤트가 키보드 선택을 덮지 않게 합니다.
      if (!inChartArea || replay) return;
      const point = chart.getActiveElements()[0];
      if (point) setSelectedMonth(point.index);
    },
  }], []);

  const chartData = useMemo<ChartData<'line'>>(() => ({
    labels: months.map(key => key.slice(2).replace('-', '.')),
    datasets: selected.map(item => {
      const isTotal = item.key === 'all';
      const shaded = isTotal || selected.length === 1;
      return {
        label: item.label,
        data: item.data,
        borderColor: item.color,
        backgroundColor: shaded ? trendFill : item.color,
        borderWidth: isTotal ? 3 : 2.5,
        fill: shaded ? 'origin' : false,
        cubicInterpolationMode: 'monotone',
        pointBackgroundColor: item.color,
        pointBorderColor: '#fff',
        pointBorderWidth: 1.5,
        pointHitRadius: 10,
      };
    }),
  }), [months, selected]);

  const options = useMemo<ChartOptions<'line'>>(() => {
    const sameYear = months[0].slice(0, 4) === months.at(-1)!.slice(0, 4);
    const pointRadius = ({ dataIndex }: ScriptableContext<'line'>) => dataIndex === index ? 5 : months.length <= 6 ? 3 : 0;
    return {
      ...chartMotion,
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false, axis: 'x' },
      events: ['click', 'mousemove', 'touchmove'],
      layout: { padding: { top: 10, right: 7, bottom: 2 } },
      plugins: { legend: { display: false }, tooltip: { enabled: false } },
      elements: {
        line: { borderCapStyle: 'round', borderJoinStyle: 'round' },
        point: { radius: pointRadius, hoverRadius: pointRadius },
      },
      scales: {
        x: {
          offset: months.length === 1,
          border: { display: false, dash: [3, 4] },
          grid: {
            drawTicks: false,
            color: ctx => ctx.tick.value === index ? '#93a8bc' : 'transparent',
          },
          ticks: {
            autoSkip: false,
            maxRotation: 0,
            padding: 10,
            color: ctx => ctx.tick.value === index ? '#164d40' : '#617286',
            font: { size: 11, weight: 500 },
            callback(value) {
              const i = Number(value);
              const last = months.length - 1;
              const gap = Math.max(1, Math.ceil(last * (sameYear ? 39 : 49) / this.width));
              const showTick = i === last || (i % gap === 0 && last - i >= gap);
              if (i !== index && (!showTick || Math.abs(i - index) < gap)) return '';
              return sameYear ? `${Number(months[i].slice(5))}월` : this.getLabelForValue(i);
            },
          },
        },
        y: {
          beginAtZero: true,
          border: { display: false, dash: [3, 4] },
          grid: { color: '#e2eaf1', drawTicks: false },
          ticks: { precision: 0, maxTicksLimit: 5, color: '#617286', font: { size: 11 }, padding: 7, callback: trendTick },
        },
      },
    };
  }, [chartMotion, months, index]);

  function toggleCategory(key: string) {
    const next = new Set(enabledCategories);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    onCategoryToggle(next);
  }

  return (
    <div className="expense-trend">
      {selected.length ? (
        <>
          <div className="expense-trend-summary" role="group" aria-label="선택한 월 지출">
            <div>
              <p>{monthLabel} · <span>{scope}</span></p>
              <strong>{amount.toLocaleString('ko-KR')}<span>원</span></strong>
            </div>
            {change !== null && (
              <div className="expense-trend-change">
                <p>전월 대비</p>
                <b className={change > 0 ? 'text-rose-600' : change < 0 ? 'text-blue-600' : 'text-slate-500'}>
                  {change === 0 ? '변동 없음' : `${change > 0 ? '+' : '−'}${Math.abs(change).toLocaleString('ko-KR')}원`}
                </b>
              </div>
            )}
          </div>
          <div className="relative h-52 sm:h-72">
            <Line
              role="slider"
              aria-label="월별 지출 추이"
              aria-valuemin={1}
              aria-valuemax={months.length}
              aria-valuenow={index + 1}
              aria-valuetext={`${monthLabel} ${scope} ${amount.toLocaleString('ko-KR')}원`}
              tabIndex={0}
              onKeyDown={event => {
                switch (event.key) {
                  case 'Home': setSelectedMonth(0); break;
                  case 'End': setSelectedMonth(months.length - 1); break;
                  case 'ArrowLeft':
                  case 'ArrowDown': setSelectedMonth(Math.max(0, index - 1)); break;
                  case 'ArrowRight':
                  case 'ArrowUp': setSelectedMonth(Math.min(months.length - 1, index + 1)); break;
                  default: return;
                }
                event.preventDefault();
              }}
              data={chartData}
              options={options}
              plugins={plugins}
            />
          </div>
        </>
      ) : (
        <div className="flex h-64 items-center justify-center text-sm text-slate-500">카테고리를 선택하세요</div>
      )}
      <div className="expense-trend-options" role="group" aria-label={`${monthLabel} 항목별 지출`}>
        {series.map((item, position) => {
          const enabled = enabledCategories.has(item.key);
          const amountId = `${legendId}-${position}`;
          return (
            <button
              key={item.key}
              type="button"
              onClick={() => toggleCategory(item.key)}
              aria-label={item.label}
              aria-pressed={enabled}
              aria-describedby={enabled ? amountId : undefined}
            >
              <span><i aria-hidden style={{ backgroundColor: item.color }} />{item.label}</span>
              {enabled && <b id={amountId}>{item.data[index].toLocaleString('ko-KR')}<small>원</small></b>}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export default memo(MonthlyTrendChart);
