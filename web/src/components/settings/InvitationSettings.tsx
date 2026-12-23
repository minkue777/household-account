'use client';

import { useCallback, useContext, useEffect, useState } from 'react';
import dynamic from 'next/dynamic';
import { Copy, UserPlus } from 'lucide-react';
import { useHousehold } from '@/contexts/HouseholdContext';
import { DeviceAccessContext } from '@/contexts/DeviceAccessContext';
import { getClientSessionScope, isClientSessionWriteBlocked, type ClientSessionScope } from '@/composition/clientSessionScope';
import { householdCommands } from '@/features/access-household/application/householdCommands';

const DeviceInvitation = dynamic(() => import('./DeviceInvitation').then(module => module.DeviceInvitation),
  { ssr: false, loading: () => <p role="status">확인 중…</p> });
const DeviceInvitationForm = dynamic(() => import('./DeviceInvitation').then(module => module.DeviceInvitationForm),
  { ssr: false, loading: () => <p role="status">확인 중…</p> });

interface InvitationView {
  invitationCode: string;
  expiresAt: string;
}

export default function InvitationSettings() {
  const { householdKey, household, currentMember, isAuthenticated, isSessionVerified, adminHouseholdView } = useHousehold();
  const session = getClientSessionScope();
  const scope = household?.devicePilot && isAuthenticated && isSessionVerified && !adminHouseholdView
    && session?.accessMode === 'member' && !isClientSessionWriteBlocked(session)
    && session.householdId === household.id && session.memberId === currentMember?.id ? session : undefined;
  return <InvitationPanel key={JSON.stringify([householdKey, scope?.sessionGeneration])}
    householdKey={household?.devicePilot && !scope ? undefined : householdKey} scope={scope} />;
}

function InvitationPanel({ householdKey, scope }: { householdKey?: string | null; scope?: ClientSessionScope }) {
  const access = useContext(DeviceAccessContext);
  const [open, setOpen] = useState(false);
  const [notice, setNotice] = useState('');
  const [invitation, setInvitation] = useState<InvitationView | null>(null);
  const [isIssuing, setIsIssuing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copyResult, setCopyResult] = useState<{ target: InvitationView; success: boolean } | null>(null);

  useEffect(() => {
    const close = () => { setOpen(false); setInvitation(null); setCopyResult(null); setNotice(''); setError(null); };
    window.addEventListener('pagehide', close);
    return () => window.removeEventListener('pagehide', close);
  }, []);

  useEffect(() => {
    if (!invitation) return;
    const remaining = Date.parse(invitation.expiresAt) - Date.now();
    const timer = window.setTimeout(() => { setInvitation(null); setCopyResult(null); }, Math.max(0, remaining));
    return () => window.clearTimeout(timer);
  }, [invitation]);

  const finishDeviceInvitation = useCallback((message: string, failed = false) => {
    setOpen(false);
    if (failed) setError(message);
    else setNotice(message);
  }, []);

  const issueInvitation = async () => {
    if (!householdKey) return;
    setError(null);
    setNotice('');
    if (scope) {
      if (open || (getClientSessionScope() === scope && !isClientSessionWriteBlocked(scope))) setOpen(!open);
      return;
    }
    setIsIssuing(true);
    try {
      const result = await householdCommands.createInvitation(householdKey);
      setInvitation(result);
      setCopyResult(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '초대 코드를 만들지 못했습니다.');
    } finally {
      setIsIssuing(false);
    }
  };

  const copyInvitation = async () => {
    if (!invitation) return;
    if (!(Date.parse(invitation.expiresAt) > Date.now())) {
      setInvitation(null);
      return;
    }
    setError(null);
    try {
      await navigator.clipboard.writeText(invitation.invitationCode);
      setCopyResult({ target: invitation, success: true });
    } catch {
      setCopyResult({ target: invitation, success: false });
    }
  };

  // 설정이 먼저 열려 이미 입력 중인 코드는 방문 확인이 늦게 끝나도 유지합니다.
  if (scope && access === 'missing' && !open && !notice) {
    return (
      <div className="p-4">
        <h2 className="mb-4 text-lg font-bold text-[#193650]">가계부 다시 연결</h2>
        <DeviceInvitationForm scope={scope} onConnected={() => window.location.reload()} />
      </div>
    );
  }

  return (
    <div className="p-4">
      <div className="flex items-center gap-3">
        <UserPlus aria-hidden className="h-5 w-5 shrink-0 text-[#126047]" strokeWidth={1.8} />
        <div className="flex-1">
          <div className="text-[15px] font-semibold text-slate-800">가구원 초대</div>
          <div className="break-keep text-[13px] text-slate-500">5분간 유효한 초대 코드</div>
        </div>
        <button
          type="button"
          onClick={issueInvitation}
          aria-expanded={scope ? open : undefined}
          disabled={isIssuing || !householdKey}
          className="winter-dialog-primary min-h-10 shrink-0 rounded-lg px-3 text-sm font-medium text-white disabled:bg-slate-300"
        >
          {isIssuing ? '생성 중...' : open ? '닫기' : invitation ? '새로 생성' : '코드 생성'}
        </button>
      </div>

      {scope && open && (
        <div className="mt-3 text-sm text-slate-800">
          <DeviceInvitation scope={scope} onDone={finishDeviceInvitation} />
        </div>
      )}
      {notice && <p role="status" className="mt-3 text-sm text-emerald-800">{notice}</p>}
      {invitation && (
        <div className="mt-3 rounded-xl bg-slate-50 p-3">
          <div className="flex items-center gap-2">
            <code className="min-w-0 flex-1 break-all text-center text-lg font-bold tracking-wider text-slate-800">
              {invitation.invitationCode}
            </code>
            <button
              type="button"
              onClick={() => void copyInvitation()}
              className="rounded-lg p-2 text-slate-500 hover:bg-white hover:text-emerald-800"
              aria-label="초대 코드 복사"
            >
              <Copy className="h-4 w-4" />
            </button>
          </div>
          <p className="mt-1 text-center text-xs text-slate-400">
            {copyResult?.target === invitation && copyResult.success ? '복사했습니다 · ' : ''}{new Date(invitation.expiresAt).toLocaleTimeString('ko-KR')}까지 유효
          </p>
          {copyResult?.target === invitation && !copyResult.success && (
            <p role="alert" className="mt-2 text-sm text-red-500">복사하지 못했습니다. 초대 코드를 직접 복사해 주세요.</p>
          )}
        </div>
      )}
      {error && <p role="alert" className="mt-2 text-sm text-red-700">{error}</p>}
    </div>
  );
}
