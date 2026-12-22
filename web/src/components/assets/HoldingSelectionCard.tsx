import { ChevronUp, CircleCheck } from 'lucide-react';
import type { ReactNode } from 'react';
import './asset-form.css';

interface HoldingSelectionCardProps {
  name: ReactNode;
  code: string;
  hideCode?: boolean;
  quote: ReactNode;
  isGoldEtf?: boolean;
  actionLabel: string;
  onAction: () => void;
  editorId?: string;
}

export default function HoldingSelectionCard({
  name, code, hideCode, quote, isGoldEtf, actionLabel, onAction, editorId,
}: HoldingSelectionCardProps) {
  const details = (
    <>
      <span className={hideCode ? 'sr-only' : 'holding-code text-xs text-slate-500'}>{code}</span>
      <span className="holding-quote text-right font-semibold text-slate-900 tabular-nums">{quote}</span>
    </>
  );
  return (
    <div className={`holding-selection relative flex items-center gap-2 rounded-xl border bg-white py-3 pl-3 pr-1 ${isGoldEtf ? 'border-amber-600 text-amber-700' : 'border-emerald-600 text-emerald-700'}`}>
      <CircleCheck aria-hidden className="h-[18px] w-[18px] shrink-0" />
      <div className="holding-selection-body min-w-0 flex-1 break-keep [overflow-wrap:anywhere]">
        <div className={`holding-title min-w-0 text-[15px] font-semibold leading-5 text-slate-900 ${hideCode ? 'holding-title-only' : ''}`}>
          {name}
        </div>
        {editorId ? (
          <button
            id={editorId}
            type="button"
            aria-expanded="true"
            aria-label={actionLabel}
            onClick={onAction}
            className="holding-collapse text-left after:absolute after:inset-0"
          >
            {details}
            <ChevronUp aria-hidden className="holding-selection-action h-11 w-11 p-3" />
          </button>
        ) : (
          <>
            {details}
            <button
              type="button"
              aria-label={actionLabel}
              onClick={onAction}
              className="holding-selection-action min-h-11 rounded-lg text-[13px] font-semibold hover:bg-slate-50"
            >
              변경
            </button>
          </>
        )}
      </div>
    </div>
  );
}
