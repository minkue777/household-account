'use client';

import { memo, useMemo, useRef } from 'react';
import { Chart as ChartJS, ArcElement, Tooltip, Legend, type ChartOptions } from 'chart.js';
import { ChevronRight } from 'lucide-react';
import { Doughnut, getElementAtEvent } from 'react-chartjs-2';
import { Expense, Category } from '@/types/expense';
import { useCategoryContext } from '@/contexts/CategoryContext';
import { useChartMotion } from '@/components/common/useChartMotion';

ChartJS.register(ArcElement, Tooltip, Legend);

interface CategoryData {
  category: Category;
  label: string;
  color: string;
  amount: number;
  percentage: number;
}

interface DonutChartProps {
  expenses: Expense[];
  onCategoryClick: (category: Category) => void;
}

function DonutChart({ expenses, onCategoryClick }: DonutChartProps) {
  const { getCategoryLabel, getCategoryColor } = useCategoryContext();
  const chartMotion = useChartMotion();
  const chartRef = useRef<ChartJS<'doughnut'>>(null);

  const { chartData, categoryDataList, totalAmount } = useMemo(() => {
    // 카테고리별 합계 계산
    const categoryTotals = new Map<Category, number>();

    let totalAmount = 0;
    expenses.forEach((expense) => {
      const current = categoryTotals.get(expense.category) || 0;
      categoryTotals.set(expense.category, current + expense.amount);
      totalAmount += expense.amount;
    });

    // 금액이 있는 카테고리만 필터링하고 정렬
    const sortedCategories = Array.from(categoryTotals.entries())
      .filter(([_, amount]) => amount > 0)
      .sort((a, b) => b[1] - a[1]);

    const categoryDataList: CategoryData[] = sortedCategories.map(([cat, amount]) => ({
      category: cat,
      label: getCategoryLabel(cat),
      color: getCategoryColor(cat),
      amount,
      percentage: totalAmount > 0 ? Math.round((amount / totalAmount) * 100) : 0,
    }));

    return {
      chartData: {
        labels: categoryDataList.map(item => item.label),
        datasets: [
          {
            data: categoryDataList.map(item => item.amount),
            backgroundColor: categoryDataList.map(item => item.color),
            borderColor: '#ffffff',
            borderWidth: 2,
          },
        ],
      },
      categoryDataList,
      totalAmount,
    };
  }, [expenses, getCategoryLabel, getCategoryColor]);

  const options = useMemo<ChartOptions<'doughnut'>>(() => ({
    ...chartMotion,
    responsive: true,
    maintainAspectRatio: false,
    cutout: '72%',
    plugins: {
      legend: {
        display: false,
      },
      tooltip: {
        callbacks: {
          label: context => ` ${context.parsed.toLocaleString()}원`,
        },
      },
    },
  }), [chartMotion]);

  const handleChartClick = (event: React.MouseEvent<HTMLCanvasElement>) => {
    if (!chartRef.current) return;

    const elements = getElementAtEvent(chartRef.current, event);
    if (elements.length > 0) {
      onCategoryClick(categoryDataList[elements[0].index].category);
    }
  };

  return (
    <div className="flex flex-col md:flex-row items-center gap-4 w-full h-full">
      {/* 도넛 차트 */}
      <div className="relative h-44 w-44 shrink-0 sm:h-52 sm:w-52">
        <Doughnut
          ref={chartRef}
          data={chartData}
          options={options}
          onClick={handleChartClick}
        />
        {/* 중앙 총액 표시 */}
        <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none">
          <span className="text-xs text-slate-500">총 지출</span>
          <span className="max-w-[68%] text-center text-[clamp(13px,4vw,17px)] font-bold tracking-tight text-[#192635] [overflow-wrap:anywhere]">
            {totalAmount.toLocaleString()}
          </span>
          <span className="text-xs text-slate-500">원</span>
        </div>
      </div>

      {/* 범례 */}
      <div className="w-full min-w-0 flex-1 divide-y divide-[#e6edf1]">
        {categoryDataList.map((data) => (
          <button
            key={data.category}
            onClick={() => onCategoryClick(data.category)}
            className="flex min-h-[49px] w-full items-center justify-between gap-2 py-2 text-left tracking-tight [@media(hover:hover)]:hover:bg-slate-50"
          >
            <div className="flex min-w-0 items-center gap-2">
              <span
                className="h-2.5 w-2.5 shrink-0 rounded-full"
                style={{ backgroundColor: data.color }}
              />
              <span className="text-sm font-medium text-slate-700 [overflow-wrap:anywhere]">{data.label}</span>
            </div>
            <div className="flex max-w-[75%] shrink-0 items-center justify-end gap-1.5 tabular-nums">
              <span className="text-right text-[15px] font-semibold text-[#192635] [overflow-wrap:anywhere]">
                {data.amount.toLocaleString()}원
              </span>
              <span className="min-w-[36px] text-right text-[13px] text-slate-500">
                {data.percentage}%
              </span>
              <ChevronRight aria-hidden className="h-4 w-4 shrink-0 text-slate-400" />
            </div>
          </button>
        ))}
      </div>
    </div>
  );
}

export default memo(DonutChart);
