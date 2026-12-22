import { CircleCheck } from 'lucide-react';
import { useId, type ReactNode } from 'react';
import './asset-form.css';

interface HoldingSelectionCardProps {
  name: ReactNode;
  code: string;
  hideCode?: boolean;
  priceLabel?: string;
  quote: ReactNode;
  isGoldEtf?: boolean;
  actionLabel: string;
  onAction: () => void;
  editorId?: string;
}

export default function HoldingSelectionCard({
  name, code, hideCode, priceLabel, quote, isGoldEtf, actionLabel, onAction, editorId,
}: HoldingSelectionCardProps) {
  const detailsId = useId();
  return (
    <div className={`holding-selection relative flex items-center gap-2 rounded-xl border bg-white p-3 ${isGoldEtf ? 'border-amber-600 text-amber-700' : 'border-emerald-600 text-emerald-700'}`}>
      <CircleCheck aria-hidden className="h-[18px] w-[18px] shrink-0" />
      <div className="holding-selection-body min-w-0 flex-1 break-keep [overflow-wrap:anywhere]">
        <div className={`holding-title min-w-0 text-[15px] font-semibold leading-5 text-slate-900 ${hideCode ? 'holding-title-only' : ''}`}>
          {name}
        </div>
        <button
          id={editorId}
          type="button"
          aria-expanded={editorId ? true : undefined}
          aria-label={actionLabel}
          aria-describedby={editorId ? undefined : `${detailsId}-code ${detailsId}-quote`}
          onClick={onAction}
          className="holding-selection-button text-left after:absolute after:inset-0"
        >
          <span id={`${detailsId}-code`} className={hideCode ? 'sr-only' : 'holding-code text-xs text-slate-500'}>{code}</span>
          <span id={`${detailsId}-quote`} className="holding-quote text-right font-semibold text-slate-900 tabular-nums">
            {priceLabel && <span className="block text-xs font-normal text-slate-500">{priceLabel}</span>}
            {quote}
          </span>
        </button>
      </div>
    </div>
  );
}
