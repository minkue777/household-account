'use client';

import dynamic from 'next/dynamic';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { ChevronRight, Settings } from 'lucide-react';
import { getClientSessionScope, isClientSessionWriteBlocked, type ClientSessionScope } from '@/composition/clientSessionScope';
import { useHousehold } from '@/contexts/HouseholdContext';
import { AndroidBridge } from '@/lib/bridges/androidBridge';
import { scheduleAfterWebFirstHomeCompletePaint } from '@/platform/performance/webStartupPerformance';
import { startDeviceVisits, type DeviceVisitIssue } from '@/platform/privacy/deviceSession';
import HouseholdAccessPanel from './HouseholdAccessPanel';

const DeviceInvitationForm = dynamic(() => import('./settings/DeviceInvitation').then(module => module.DeviceInvitationForm),
  { ssr: false, loading: () => <div className="h-56 rounded-xl bg-slate-50" aria-busy="true" /> });

const notices = {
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

export default function DeviceVisitStatus({ scope, onCheck }: {
  scope: ClientSessionScope;
  onCheck?: (check?: { scope: ClientSessionScope; missing: boolean }) => void;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const { household } = useHousehold();
  const [issue, setIssue] = useState<DeviceVisitIssue>();
  const [queue, setQueue] = useState<{ ids: string[]; auto?: boolean }>({ ids: [] });
  const visits = useRef<ReturnType<typeof startDeviceVisits> | undefined>(undefined);

  useEffect(() => {
    let disposed = false;
    const current = () => !disposed && getClientSessionScope() === scope && !isClientSessionWriteBlocked(scope);
    const cancel = scheduleAfterWebFirstHomeCompletePaint(() => {
      if (!current()) return;
      visits.current = startDeviceVisits(scope, problem => {
        if (!current()) return;
        onCheck?.({ scope, missing: problem === 'missing' });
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
      onCheck?.();
    };
  }, [scope, onCheck]);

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
  if (issue === 'missing') {
    if (pathname === '/settings') return null;
    return (
      <HouseholdAccessPanel title="가계부 다시 연결" householdName={household?.name}>
        <DeviceInvitationForm scope={scope} onConnected={() => window.location.reload()} />
        <Link href="/settings" className="mx-auto -mb-3 mt-3 flex min-h-11 w-fit items-center gap-1.5 rounded-lg px-3 text-sm font-medium text-slate-600">
          <Settings aria-hidden size={16} /> 설정 열기 <ChevronRight aria-hidden size={15} />
        </Link>
      </HouseholdAccessPanel>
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
