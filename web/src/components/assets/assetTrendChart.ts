import type { Chart, Plugin, ScriptableContext } from 'chart.js';

export function assetTrendTick(value: number | string) {
  const amount = Number(value);
  if (!amount) return '0';
  const magnitude = Math.abs(amount);
  if (magnitude < 10_000) return amount.toLocaleString('ko-KR') + '원';
  const [unit, suffix] = magnitude >= 100_000_000 ? [100_000_000, '억'] as const : [10_000, '만'] as const;
  return (amount / unit).toLocaleString('ko-KR', { maximumFractionDigits: 8 }) + suffix;
}

export function assetTrendFill({ chart, dataset }: ScriptableContext<'line'>) {
  const area = chart.chartArea;
  if (!area) return 'transparent';
  const fill = chart.ctx.createLinearGradient(0, area.top, 0, area.bottom);
  const color = dataset.borderColor;
  fill.addColorStop(0, `${color}42`);
  fill.addColorStop(0.65, `${color}17`);
  fill.addColorStop(1, `${color}03`);
  return fill;
}

function drawExtremes(chart: Chart<'line'>) {
  const { ctx, chartArea: area } = chart;
  const points = chart.getDatasetMeta(0).data;
  const { data, borderColor } = chart.data.datasets[0];
  let high = -1;
  let low = -1;
  for (let i = 0; i < data.length; i++) {
    if (data[i] == null) continue;
    if (high < 0 || Number(data[i]) > Number(data[high])) high = i;
    if (low < 0 || Number(data[i]) < Number(data[low])) low = i;
  }
  if (high < 0 || points[low].y - points[high].y < 36) return;

  ctx.font = '600 12px system-ui, sans-serif';
  ctx.textBaseline = 'middle';
  for (const index of [high, low]) {
    const point = points[index];
    const isHigh = index === high;
    const text = `${isHigh ? '최고' : '최저'} ${Number(data[index]).toLocaleString('ko-KR')}원`;
    const width = ctx.measureText(text).width;
    const x = Math.min(area.right - width, Math.max(area.left, point.x - width / 2));
    const y = point.y + (isHigh ? -18 : 18);
    if (index !== data.length - 1) {
      ctx.beginPath();
      ctx.arc(point.x, point.y, 3.5, 0, Math.PI * 2);
      ctx.fillStyle = String(borderColor);
      ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = 'white';
      ctx.stroke();
    }
    ctx.lineWidth = 4;
    ctx.strokeStyle = 'white';
    ctx.strokeText(text, x, y);
    ctx.fillStyle = isHigh ? String(borderColor) : '#52657a';
    ctx.fillText(text, x, y);
  }
}

export function clearAssetTrend(chart: Chart<'line'>) {
  chart.setActiveElements([]);
  chart.tooltip?.setActiveElements([], { x: 0, y: 0 });
}

export function createAssetTrendPlugin(): Plugin<'line'> {
  // 터치 시작 시 Chart.js가 먼저 활성화하므로 실제로 탭한 날짜만 따로 기억합니다.
  let tapped: number | undefined;
  return {
    id: 'assetTrendFocus',
    beforeUpdate(chart) {
      tapped = undefined;
      if (chart.getActiveElements().length) clearAssetTrend(chart);
    },
    afterEvent(chart, args) {
      const index = chart.getActiveElements()[0]?.index;
      if (args.event.type === 'click' && args.inChartArea) {
        if (index !== undefined && tapped === index) {
          clearAssetTrend(chart);
          args.changed = true;
          tapped = undefined;
        } else {
          tapped = index;
        }
      } else if (index !== tapped) {
        tapped = undefined;
      }
    },
    beforeDatasetsDraw(chart) {
      const active = chart.getActiveElements()[0];
      if (!active) return;
      const { ctx, chartArea: area } = chart;
      const { x } = active.element;
      ctx.save();
      ctx.strokeStyle = '#91a6bd';
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(x, area.top);
      ctx.lineTo(x, area.bottom);
      ctx.stroke();
      ctx.restore();
    },
    afterDatasetsDraw(chart) {
      if (chart.data.datasets.length !== 1 || chart.getActiveElements().length) return;
      const { ctx } = chart;
      ctx.save();
      drawExtremes(chart);
      ctx.restore();
    },
  };
}
