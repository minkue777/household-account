'use client';

import { useState } from 'react';
import Image from 'next/image';
import { ChevronDown } from 'lucide-react';
import sharedShortcut from '@/features/payment-capture/application/sharedShortcut.json';

const steps = [
  {
    instruction: <>단축어 앱에서 <strong>{sharedShortcut.name}</strong>을 길게 누르세요.</>,
    src: '/guide/ios-hold.jpg', width: 636, height: 290, alt: '모든 단축어에서 길게 누를 가계부 결제 자동등록 카드',
  },
  {
    instruction: <>메뉴 맨 위의 <strong>편집</strong>을 누르세요.</>,
    src: '/guide/ios-edit.jpg', width: 636, height: 224, alt: '단축어 메뉴의 편집 버튼',
  },
  {
    instruction: <>결제 앱을 확인하고 ‘알림을 수신할 때’ 옆 <strong>파란 화살표</strong>를 누르세요. 빠진 앱은 <strong>＋</strong>로 추가하세요.</>,
    src: '/guide/ios-trigger.jpg', width: 684, height: 267, alt: '앱 알림 조건 끝에 있는 파란 화살표 위치',
  },
  {
    instruction: <><strong>자동화</strong>를 켜세요. ‘알리기’는 꺼 두셔도 됩니다.</>,
    src: '/guide/ios-enabled.jpg', width: 684, height: 207, alt: '자동화 스위치는 켜고 알리기는 꺼 둔 화면',
  },
];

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
            <p className="mb-3"><strong>단축어 설치 → 단축어 추가</strong>를 누르세요. 같은 이름의 단축어가 있다면 <strong>대치</strong>를 선택하세요.</p>
          )}
          <ol className="space-y-4 text-sm">
            {steps.map(({ instruction, src, width, height, alt }, index) => (
              <li key={src}>
                <p className="flex gap-2">
                  <span aria-hidden className="mt-0.5 grid h-5 w-5 shrink-0 place-items-center rounded-full bg-[#126047] text-xs font-semibold text-white">{index + 1}</span>
                  <span>{instruction}</span>
                </p>
                <Image unoptimized src={src} width={width} height={height} alt={alt}
                  className="mx-auto mt-2 h-auto w-full max-w-[340px] rounded-xl" />
              </li>
            ))}
          </ol>
          <p className="mt-3 text-sm">{autoConnect
            ? <>가계부로 돌아와 <strong>자동 연결</strong> 또는 <strong>다시 연결</strong>을 누르세요. 단축어에서 <strong>확인</strong>을 누른 뒤 가계부에 ‘단축어가 연결됐어요.’가 뜨면 완료입니다.</>
            : '문자도 등록하려면 아래 메시지 조건에서도 자동화를 켜세요.'}</p>
        </div>
      )}
    </details>
  );
}
