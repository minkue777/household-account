import { ChevronRight, type LucideIcon } from 'lucide-react';

interface SettingsSectionButtonProps {
  icon: LucideIcon;
  title: string;
  summary: string;
  expanded: boolean;
  highlightExpanded?: boolean;
  onClick: () => void;
}

export default function SettingsSectionButton({
  icon: Icon, title, summary, expanded, highlightExpanded = true, onClick,
}: SettingsSectionButtonProps) {
  return (
    <button
      type="button"
      aria-expanded={expanded}
      onClick={onClick}
      className={`flex min-h-[58px] w-full items-center gap-2 px-4 py-2.5 text-left text-[#192635] transition-colors focus-visible:outline-offset-[-3px] [@media(hover:hover)]:hover:bg-slate-50 ${
        highlightExpanded ? 'aria-expanded:bg-emerald-50' : ''
      }`}
    >
      <Icon aria-hidden className="mr-1 h-5 w-5 shrink-0 text-[#126047]" strokeWidth={1.8} />
      <span className="shrink-0 text-[15px] font-semibold">{title}</span>
      <span className="ml-auto min-w-0 break-keep text-right text-sm tabular-nums text-slate-500 [overflow-wrap:anywhere]">
        {summary}
      </span>
      <ChevronRight aria-hidden className={`h-4 w-4 shrink-0 text-slate-400 transition-transform ${expanded ? 'rotate-90' : ''}`} />
    </button>
  );
}
