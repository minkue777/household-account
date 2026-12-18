'use client';

import dynamic from 'next/dynamic';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { getClientSessionScope, isClientSessionWriteBlocked, type ClientSessionScope } from '@/composition/clientSessionScope';
import { AndroidBridge } from '@/lib/bridges/androidBridge';
import { scheduleAfterWebFirstHomeCompletePaint } from '@/platform/performance/webStartupPerformance';
import { startDeviceVisits, type DeviceVisitIssue } from '@/platform/privacy/deviceSession';

const DeviceInvitationForm = dynamic(() => import('./settings/DeviceInvitation').then(module => module.DeviceInvitationForm),
  { ssr: false });

const notices = {
  missing: '이미 연결된 가족의 휴대폰에서 초대 코드를 받아 가계부를 연결해 주세요.',
  unsupported: '이 브라우저에서는 결제 알림을 열 수 없습니다. 다른 등록 기기에서 확인해 주세요.',
  retry: '결제 내역을 동기화하지 못했습니다.',
  settlement: '가계부 정산을 완료하지 못했습니다.',
  connect: '이 기기를 자동으로 연결하지 못했습니다.',
};

function editing() {
  return document.body.style.overflow === 'hidden' || document.querySelector('[aria-modal="true"]')
    || document.activeElement?.matches('input, textarea, select, [contenteditable=true]')
    || new URLSearchParams(window.location.search).has('edit');
}

export default function DeviceVisitStatus({ scope }: { scope: ClientSessionScope }) {
  const router = useRouter();
  const pathname = usePathname();
  const [issue, setIssue] = useState<DeviceVisitIssue>();
  const [joining, setJoining] = useState(false);
  const [queue, setQueue] = useState<{ ids: string[]; auto?: boolean }>({ ids: [] });
  const visits = useRef<ReturnType<typeof startDeviceVisits> | undefined>(undefined);

  useEffect(() => {
    let disposed = false;
    const current = () => !disposed && getClientSessionScope() === scope && !isClientSessionWriteBlocked(scope);
    const cancel = scheduleAfterWebFirstHomeCompletePaint(() => {
      if (!current()) return;
      visits.current = startDeviceVisits(scope, problem => {
        if (!current()) return;
        if (problem !== 'missing') setJoining(false);
        setIssue(problem);
      }, ids => {
        if (!current() || !AndroidBridge.isAvailable()) return;
        const onHome = window.location.pathname === '/' && !editing();
        void AndroidBridge.isQuickEditOverlayEnabled(scope.householdId, scope.memberId)
          .catch(() => undefined)
          .then(enabled => {
            if (!current() || enabled === false) return;
            const newest = ids.slice().reverse();
            setQueue(previous => ({
              ids: Array.from(new Set([...previous.ids, ...newest])),
              auto: previous.ids.length ? previous.auto : enabled && onHome,
            }));
          });
      });
    }, { fallbackMs: 3000, idleTimeoutMs: 1000 });
    return () => {
      disposed = true;
      cancel();
      visits.current?.stop();
      visits.current = undefined;
    };
  }, [scope]);

  // 자동 편집은 새로 들어온 묶음의 최신 한 건만 시작합니다. 다른 입력이 있거나
  // 여러 건이 이어지면 기존 편집을 덮지 않고 다음 내역을 직접 열 수 있게 둡니다.
  const next = queue.ids[0];
  useEffect(() => {
    if (!next || !queue.auto || getClientSessionScope() !== scope || isClientSessionWriteBlocked(scope)) return;
    if (pathname === '/' && document.visibilityState === 'visible' && !editing()) {
      router.replace('/?edit=' + encodeURIComponent(next), { scroll: false });
      setQueue(previous => ({ ids: previous.ids.slice(1) }));
    } else setQueue(previous => ({ ids: previous.ids }));
  }, [next, queue.auto, pathname, router, scope]);

  if ((!issue && !next) || getClientSessionScope() !== scope) return null;
  function openNext() {
    if (getClientSessionScope() !== scope || isClientSessionWriteBlocked(scope) || editing()) return;
    router.push('/?edit=' + encodeURIComponent(next), { scroll: false });
    setQueue(previous => ({ ids: previous.ids.slice(1) }));
  }

  // 전환 후 아직 가계부를 읽을 수 없는 기기에서도 설정 로딩을 기다리지 않고 연결합니다.
  if (issue === 'missing' && pathname !== '/settings') {
    return (
      <div role="status" className="sticky top-0 z-[70] space-y-2 bg-amber-50 px-4 py-2 text-sm text-amber-950">
        <p>{notices.missing}</p>
        {joining && <DeviceInvitationForm scope={scope} onConnected={() => window.location.reload()} />}
        <div className="flex items-center justify-between gap-2 font-semibold">
          <button type="button" className="min-h-11" onClick={() => setJoining(!joining)}>
            {joining ? '닫기' : '초대 코드 입력'}
          </button>
          <Link href="/settings" className="underline">설정 열기</Link>
        </div>
      </div>
    );
  }

  return (
    <div role="status" className="sticky top-0 z-[70] flex items-center justify-between gap-3 bg-amber-50 px-4 py-2 text-sm text-amber-950">
      {issue ? <>
        <span>{notices[issue]}</span>
        {(issue === 'retry' || issue === 'settlement' || issue === 'connect') &&
          <button type="button" className="shrink-0 font-semibold underline" onClick={() => visits.current?.retry()}>다시 시도</button>}
      </> : <>
        <button type="button" className="font-semibold underline" onClick={openNext}>새 결제 {queue.ids.length}건 편집</button>
        <button type="button" onClick={() => setQueue({ ids: [] })}>닫기</button>
      </>}
    </div>
  );
}
