'use client';

import { useState } from 'react';
import { ArrowUpRight, ChevronDown } from 'lucide-react';
import sharedShortcut from '@/features/payment-capture/application/sharedShortcut.json';

export default function ShortcutAutomationGuide({ onCheck }: { onCheck: () => void }) {
  const [open, setOpen] = useState(false);
  const checkUrl = `shortcuts://run-shortcut?name=${encodeURIComponent(sharedShortcut.name)}&input=text&text=${encodeURIComponent('[가계부 연결 확인]')}`;
  return (
    <details onToggle={event => setOpen(event.currentTarget.open)}
      className="group mt-3 rounded-xl bg-[#f2f7f5] text-[13px] leading-relaxed text-slate-700">
      <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-1 px-3 font-semibold text-[#126047]">
        카드사 앱 알림 연결
        <ChevronDown aria-hidden size={16} className="group-open:rotate-180" />
      </summary>
      {open && (
        <div className="break-keep px-3 pb-3">
          <a href={checkUrl} onClick={onCheck} className="inline-flex min-h-10 items-center gap-1 font-semibold text-[#126047]">
            지출 없이 연결 확인 <ArrowUpRight aria-hidden size={15} />
          </a>
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 border-t border-emerald-900/10 pt-2">
            <dt className="font-medium">서버 전송</dt>
            <dd>선택한 앱 알림과 ‘원’ 포함 문자(모든 발신자)</dd>
            <dt className="font-medium">진단 저장</dt>
            <dd>해석하지 못한 알림과 문자의 원문만</dd>
          </dl>
        </div>
      )}
    </details>
  );
}
