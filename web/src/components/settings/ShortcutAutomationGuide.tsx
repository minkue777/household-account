'use client';

import { useState } from 'react';
import { ArrowUpRight, ChevronDown, Check, Copy } from 'lucide-react';
import sharedShortcut from '@/features/payment-capture/application/sharedShortcut.json';

const shortcutName = '가계부 문자등록';

// iOS의 '텍스트 일치'에서 전체 결과를 그대로 전달한다. 키나 개인 정보를 넣지 않는다.
const paymentPattern = String.raw`(?is)^\[카드알림\](?!.*(?:인\s*증|OTP|비밀\s*번호|로그인|본인\s*확인|일회용|광\s*고|이벤트|혜택|거절|거부|미승인|실패|예정|명세서|청구서))(?=.*(?:승인|취소|결제|이용|사용|환불))(?=.*[0-9]\s*원).+$`;
const description = [
  '‘카드 결제 알림’이라는 단축어를 만들어 줘. 알림 자동화에서 내가 선택한 카드사 앱의 알림만 즉시 실행해. 앱은 직접 선택할게.',
  '텍스트 동작에 첫 줄은 [카드알림], 둘째 줄은 알림의 제목, 셋째 줄은 알림의 본문을 넣어. 알림 변수에서 가져와.',
  `이 텍스트에서 다음 정규식으로 텍스트 일치 동작을 실행해. ${paymentPattern}`,
  `일치하는 값이 있을 때만 그 값을 기존 ‘${shortcutName}’ 단축어에 입력으로 전달해 실행해. 그 외에는 아무것도 하지 마. 다른 앱이나 URL로 보내지 마.`,
].join('\n');

function CopyGuide({ value, label }: { value: string; label: string }) {
  const [state, setState] = useState<'ready' | 'copied' | 'manual'>('ready');

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setState('copied');
    } catch {
      setState('manual');
    }
  }

  return (
    <>
      <button type="button" onClick={() => void copy()}
        className="inline-flex min-h-10 items-center gap-1.5 font-semibold text-[#126047]">
        {state === 'copied' ? <Check aria-hidden size={15} /> : <Copy aria-hidden size={15} />}
        {state === 'copied' ? '복사했어요' : label}
      </button>
      {state === 'manual' && (
        <p className="select-text whitespace-pre-wrap break-all rounded-lg bg-white p-2 text-xs">{value}</p>
      )}
    </>
  );
}

export default function ShortcutAutomationGuide({ shared, onCheck }: { shared: boolean; onCheck: () => void }) {
  const [open, setOpen] = useState(false);
  const name = shared ? sharedShortcut.name : shortcutName;
  const checkUrl = `shortcuts://run-shortcut?name=${encodeURIComponent(name)}&input=text&text=${encodeURIComponent('[가계부 연결 확인]')}`;
  return (
    <details onToggle={event => setOpen(event.currentTarget.open)}
      className="group mt-3 rounded-xl bg-[#f2f7f5] text-[13px] leading-relaxed text-slate-700">
      <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-1 px-3 font-semibold text-[#126047]">
        카드사 앱 알림 연결 · iOS 27
        <ChevronDown aria-hidden size={16} className="group-open:rotate-180" />
      </summary>
      {open && (
        <div className="space-y-3 break-keep px-3 pb-3">
          <section>
            <h3 className="font-semibold text-slate-900">1. 가계부 연결 확인</h3>
            <p>본인 계정에 카드를 등록하고 ‘{name}’을 설치해 주세요. 이미 설치했다면 키를 다시 발급할 필요가 없어요.</p>
            <a href={checkUrl} onClick={onCheck} className="inline-flex min-h-10 items-center gap-1 font-semibold text-[#126047]">
              지출 없이 연결 확인 <ArrowUpRight aria-hidden size={15} />
            </a>
            <p>처음 한 번 서버 연결을 허용하고 가계부로 돌아오세요. 단축어 이름을 바꿨다면 원래대로 돌려주세요.</p>
          </section>
          <section className="border-t border-emerald-900/10 pt-3">
            <h3 className="font-semibold text-slate-900">{shared ? '2. 알림과 문자 확인' : '2. 카드 앱을 한 번에 선택'}</h3>
            <p>{shared
              ? '공유본에는 카드사 앱 10개와 토스·네이버페이·카카오페이가 들어 있어요. 설치 후 ‘알림’에 사용하는 앱이 빠져 있으면 추가해 주세요.'
              : '결제 알림을 받는 카드사 앱만 선택하세요. 문자나 카카오톡은 선택하지 마세요.'}</p>
            <p className="mt-1">현재 KB Pay·삼성카드·NH Pay·롯데카드의 일부 형식을 지원해요. 다른 카드사도 미리 선택해 두면 지원이 추가된 뒤부터 자동 등록돼요.</p>
            {shared ? (
              <p className="mt-1">‘메시지’는 발신자 제한 없이 ‘원’ 포함 조건으로 설정돼요.</p>
            ) : <LegacyAutomationHelp />}
          </section>
          <section className="border-t border-emerald-900/10 pt-3">
            <h3 className="font-semibold text-slate-900">3. 자동화 켜기</h3>
            {shared && <p>같은 결제를 처리하는 기존 자동화는 끄고, 사용할 알림과 메시지 자동화만 ‘즉시 실행’으로 켜세요.</p>}
            <p>{shared
              ? '일부 인증번호 등을 제외한 앱 알림의 제목과 본문, 조건에 맞는 문자 내용이 가계부 서버로 전송됩니다.'
              : '앱과 필터를 확인하고 자동화를 켜세요. 필터에 맞는 알림의 제목과 본문이 서버로 전송됩니다.'}
              {' '}앱 알림 원문은 기본적으로 저장하지 않아요. 오류 진단을 켠 경우에만 2시간 안에 다시 보낸 지정 알림 1건을 임시 저장해요. 다음 결제 후 이곳에서 결과를 확인하세요.</p>
          </section>
          {!shared && <details className="border-t border-emerald-900/10 pt-2">
            <summary className="cursor-pointer py-1 font-medium">iOS 26 이하 · 결제 문자로 등록</summary>
            <p>단축어 앱 → 자동화 → 메시지에서 카드사 발신자를 선택하고 ‘즉시 실행 → {shortcutName}’으로 연결하세요. 승인과 취소 문자가 모두 포함되도록 설정하세요.</p>
          </details>}
        </div>
      )}
    </details>
  );
}

function LegacyAutomationHelp() {
  return (
    <>
      <div className="my-2 rounded-lg bg-white px-3 py-2">
        <p>Apple Intelligence를 쓰시면 설명을 복사해 새 단축어의 설명란에 붙여 넣으세요. 생성된 동작은 아래와 비교해 주세요.</p>
        <div className="flex flex-wrap items-center gap-x-4">
          <CopyGuide value={description} label="설명 복사" />
          <a href="shortcuts://create-shortcut" className="inline-flex min-h-10 items-center gap-1 font-semibold text-[#126047]">
            새 단축어 열기 <ArrowUpRight aria-hidden size={15} />
          </a>
        </div>
      </div>
      <details>
        <summary className="cursor-pointer py-1 font-semibold text-[#126047]">직접 만들기 · 동작 확인</summary>
        <ol className="mt-1 list-decimal space-y-2 pl-4">
          <li>새 단축어에서 ‘자동화 → 알림’을 추가하고 카드 앱과 즉시 실행을 선택하세요.</li>
          <li>‘텍스트’ 동작을 추가하세요. 첫 줄은 그대로 적고, 나머지 두 줄은 ‘알림’ 변수에서 각각 선택하세요.
            <div className="mt-1 rounded-lg bg-white p-2">
              <span className="select-text">[카드알림]</span><br />
              <span className="text-[#126047]">알림 › 제목</span><br />
              <span className="text-[#126047]">알림 › 본문</span>
            </div>
          </li>
          <li>‘텍스트 일치’에 아래 결제 필터를 넣어 인증번호와 광고를 제외하세요.<br />
            <CopyGuide value={paymentPattern} label="결제 필터 복사" />
          </li>
          <li>‘만약’에서 일치 결과가 있을 때만 ‘단축어 실행 → {shortcutName}’을 넣고 입력으로 일치 결과를 지정하세요.</li>
        </ol>
      </details>
    </>
  );
}
