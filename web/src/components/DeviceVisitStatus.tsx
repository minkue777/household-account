'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { getClientSessionScope, isClientSessionWriteBlocked, type ClientSessionScope } from '@/composition/clientSessionScope';
import { AndroidBridge } from '@/lib/bridges/androidBridge';
import { scheduleAfterWebFirstHomeCompletePaint } from '@/platform/performance/webStartupPerformance';
import type { DeviceInboxIssue } from '@/platform/privacy/deviceInboxSync';
import { startDeviceVisits } from '@/platform/privacy/deviceSession';

const notices = {
  missing: '이 기기에서 결제 내역을 반영하려면 설정에서 기기 복구 키를 등록해 주세요.',
  unsupported: '이 브라우저에서는 결제 알림을 열 수 없습니다. 다른 등록 기기에서 확인해 주세요.',
  retry: '결제 내역을 동기화하지 못했습니다.',
};

function editing() {
  return document.body.style.overflow === 'hidden' || document.querySelector('[aria-modal="true"]')
    || document.activeElement?.matches('input, textarea, select, [contenteditable=true]')
    || new URLSearchParams(window.location.search).has('edit');
}

export default function DeviceVisitStatus({ scope }: { scope: ClientSessionScope }) {
  const router = useRouter();
  const pathname = usePathname();
  const [issue, setIssue] = useState<DeviceInboxIssue>();
  const [queue, setQueue] = useState<{ ids: string[]; auto?: boolean }>({ ids: [] });
  const visits = useRef<ReturnType<typeof startDeviceVisits> | undefined>(undefined);

  useEffect(() => {
    let disposed = false;
    const current = () => !disposed && getClientSessionScope() === scope && !isClientSessionWriteBlocked(scope);
    const cancel = scheduleAfterWebFirstHomeCompletePaint(() => {
      if (!current()) return;
      visits.current = startDeviceVisits(scope, problem => {
        if (current()) setIssue(problem);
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
              auto: enabled && onHome && !previous.ids.length,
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

  return (
    <div role="status" className="sticky top-0 z-[70] flex items-center justify-between gap-3 bg-amber-50 px-4 py-2 text-sm text-amber-950">
      {issue ? <>
        <span>{notices[issue]}</span>
        {issue === 'missing' && pathname !== '/settings' &&
          <Link href="/settings" className="shrink-0 font-semibold underline">설정 열기</Link>}
        {issue === 'retry' &&
          <button type="button" className="shrink-0 font-semibold underline" onClick={() => visits.current?.retry()}>다시 시도</button>}
      </> : <>
        <button type="button" className="font-semibold underline" onClick={openNext}>새 결제 {queue.ids.length}건 편집</button>
        <button type="button" onClick={() => setQueue({ ids: [] })}>닫기</button>
      </>}
    </div>
  );
}
