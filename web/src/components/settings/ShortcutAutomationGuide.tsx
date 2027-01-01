'use client';

import { useState } from 'react';
import Image from 'next/image';
import { ChevronDown } from 'lucide-react';
import sharedShortcut from '@/features/payment-capture/application/sharedShortcut.json';

export default function ShortcutAutomationGuide({ autoConnect }: { autoConnect: boolean }) {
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
          {autoConnect && (
            <p className="mb-2">같은 이름의 단축어가 이미 있다면 설치할 때 <strong>대치</strong>를 선택하세요.</p>
          )}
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
          <p className="mt-2">{autoConnect
            ? '가계부로 돌아와 자동 연결 또는 다시 연결을 누르세요.'
            : '문자도 등록하려면 아래 메시지 조건에서도 자동화를 켜세요.'}</p>
        </div>
      )}
    </details>
  );
}
