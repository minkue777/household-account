'use client';

import { useState, type ReactNode } from 'react';
import Image from 'next/image';
import { ArrowUpRight, ChevronDown } from 'lucide-react';
import sharedShortcut from '@/features/payment-capture/application/sharedShortcut.json';

const englishName = 'GagegomPay';

// iCloud 공유본은 이름만 자모로 분리되어 있습니다. 단축어가 검사하는 입력은 그대로 보냅니다.
function checkUrl(name: string) {
  return `shortcuts://run-shortcut?name=${encodeURIComponent(name)}&input=text&text=${encodeURIComponent('[가계부 연결 확인]')}`;
}

export default function ShortcutAutomationGuide({ onCheck, checkResult, nameHelpOpen, onToggleNameHelp }: {
  onCheck: () => void;
  checkResult: ReactNode;
  nameHelpOpen: boolean;
  onToggleNameHelp: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={event => setOpen(event.currentTarget.open)}
      className="group mt-3 rounded-xl bg-[#f2f7f5] text-[13px] leading-relaxed text-slate-700">
      <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-1 px-3 font-semibold text-[#126047]">
        카드사 앱 알림 연결
        <ChevronDown aria-hidden size={16} className="group-open:rotate-180" />
      </summary>
      {open && (
        <div className="break-keep px-3 pb-3">
          <p>단축어 앱에서 <strong>{sharedShortcut.name}</strong>의 <strong>···</strong> 버튼을 눌러 편집 화면을 여세요.</p>
          <ol className="mt-3 space-y-3 text-sm">
            <li>
              <p><strong className="mr-1 text-[#126047]">1.</strong> ‘앱에서 알림을 수신할 때’ 옆 <strong>파란 화살표</strong>를 누르세요.</p>
              <Image unoptimized src="/guide/shortcut-expand.svg" width={320} height={118}
                className="mx-auto mt-1.5 h-auto w-full max-w-[340px] rounded-xl"
                alt="앱 알림 조건 끝에 있는 파란 화살표 위치" />
            </li>
            <li>
              <p><strong className="mr-1 text-[#126047]">2.</strong> <strong>자동화</strong>를 초록색으로 켜세요. ‘알리기’는 꺼 두셔도 됩니다.</p>
              <Image unoptimized src="/guide/shortcut-enable.svg" width={320} height={136}
                className="mx-auto mt-1.5 h-auto w-full max-w-[340px] rounded-xl"
                alt="자동화 스위치는 초록색으로 켜고 아래 알리기는 꺼 둔 예시" />
            </li>
          </ol>
          <p className="mt-2">문자도 등록하려면 아래 메시지 조건에서도 자동화를 켜세요.</p>
          <a href={checkUrl(sharedShortcut.name.normalize('NFD'))} onClick={onCheck} className="mt-3 flex min-h-11 items-center justify-center gap-1 rounded-xl border border-emerald-900/15 bg-white text-sm font-semibold text-[#126047]">
            지출 없이 연결 확인 <ArrowUpRight aria-hidden size={15} />
          </a>
          {checkResult}
          <button type="button" aria-expanded={nameHelpOpen} onClick={onToggleNameHelp}
            className="flex min-h-11 w-full items-center justify-center gap-1 text-slate-600">
            단축어를 찾지 못했나요?
            <ChevronDown aria-hidden size={15} className={nameHelpOpen ? 'rotate-180' : ''} />
          </button>
          {nameHelpOpen && (
            <div className="mb-2">
              <p>‘파일이 존재하지 않습니다’가 뜨면 먼저 아래 링크를 누르세요.</p>
              <a href={checkUrl(sharedShortcut.name.normalize('NFC'))} onClick={onCheck} className="inline-flex min-h-11 items-center gap-1 font-semibold text-[#126047] underline underline-offset-4">
                다른 이름 형식으로 확인 <ArrowUpRight aria-hidden size={15} />
              </a>
              <p>계속 안 열리면 단축어 앱에서 <strong>··· → 상단 ▾ → 이름 변경</strong>을 눌러 이름만 <strong>{englishName}</strong>로 바꾸세요.</p>
              <a href={checkUrl(englishName)} onClick={onCheck} className="inline-flex min-h-11 items-center gap-1 font-semibold text-[#126047] underline underline-offset-4">
                {englishName}로 확인 <ArrowUpRight aria-hidden size={15} />
              </a>
            </div>
          )}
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
