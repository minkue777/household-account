import type { ScriptableContext } from 'chart.js';

export function trendTick(value: number | string) {
  const amount = Number(value);
  if (!amount) return '0';
  const magnitude = Math.abs(amount);
  if (magnitude < 10_000) return amount.toLocaleString('ko-KR') + '원';
  const [unit, suffix] = magnitude >= 100_000_000 ? [100_000_000, '억'] as const : [10_000, '만'] as const;
  return (amount / unit).toLocaleString('ko-KR', { maximumFractionDigits: 8 }) + suffix;
}

export function trendFill({ chart, dataset }: ScriptableContext<'line'>) {
  const area = chart.chartArea;
  if (!area) return 'transparent';
  const fill = chart.ctx.createLinearGradient(0, area.top, 0, area.bottom);
  const color = dataset.borderColor;
  fill.addColorStop(0, `${color}42`);
  fill.addColorStop(0.65, `${color}17`);
  fill.addColorStop(1, `${color}03`);
  return fill;
}
