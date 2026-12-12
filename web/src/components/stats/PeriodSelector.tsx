'use client';

export type PeriodPreset = '3months' | '6months' | '1year' | 'custom';

export interface CustomDateRange {
  startDate: string;
  endDate: string;
  onStartDateChange: (date: string) => void;
  onEndDateChange: (date: string) => void;
}

interface PeriodSelectorProps {
  periodPreset: PeriodPreset;
  onPresetChange: (preset: PeriodPreset) => void;
  customRange: CustomDateRange;
}

const PRESETS: { key: PeriodPreset; label: string }[] = [
  { key: '3months', label: '3개월' },
  { key: '6months', label: '6개월' },
  { key: '1year', label: '1년' },
  { key: 'custom', label: '직접 선택' },
];

export default function PeriodSelector({
  periodPreset,
  onPresetChange,
  customRange,
}: PeriodSelectorProps) {
  return (
    <>
      <div className="winter-periods">
        {PRESETS.map(({ key, label }) => (
          <button
            key={key}
            type="button"
            aria-pressed={periodPreset === key}
            onClick={() => onPresetChange(key)}
          >
            {label}
          </button>
        ))}
      </div>

      {periodPreset === 'custom' && (
        <div className="mt-3 grid grid-cols-[1fr_auto_1fr] items-center gap-2 text-sm">
          <input
            type="month"
            aria-label="시작 월"
            value={customRange.startDate ? customRange.startDate.substring(0, 7) : ''}
            onChange={(e) =>
              customRange.onStartDateChange(e.target.value ? `${e.target.value}-01` : '')
            }
            className="min-w-0 rounded-lg border border-slate-300 px-1 py-2 focus:ring-2 focus:ring-emerald-700"
          />
          <span className="text-slate-400">~</span>
          <input
            type="month"
            aria-label="종료 월"
            value={customRange.endDate ? customRange.endDate.substring(0, 7) : ''}
            onChange={(e) => {
              if (e.target.value) {
                const [year, month] = e.target.value.split('-');
                const lastDay = new Date(parseInt(year), parseInt(month), 0).getDate();
                customRange.onEndDateChange(`${e.target.value}-${lastDay}`);
              } else {
                customRange.onEndDateChange('');
              }
            }}
            className="min-w-0 rounded-lg border border-slate-300 px-1 py-2 focus:ring-2 focus:ring-emerald-700"
          />
        </div>
      )}
    </>
  );
}
