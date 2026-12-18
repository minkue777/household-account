'use client';

import { useEffect, useState } from 'react';
import dynamic from 'next/dynamic';
import { Copy, UserPlus } from 'lucide-react';
import { useHousehold } from '@/contexts/HouseholdContext';
import { getClientSessionScope, isClientSessionWriteBlocked, type ClientSessionScope } from '@/composition/clientSessionScope';
import { householdCommands } from '@/features/access-household/application/householdCommands';

const ExistingMemberInvitation = dynamic(() => import('./DeviceInvitation').then(module => module.ExistingMemberInvitation),
  { ssr: false });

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
  const [mode, setMode] = useState<'choose' | 'existing'>();
  const [notice, setNotice] = useState('');
  const [invitation, setInvitation] = useState<InvitationView | null>(null);
  const [isIssuing, setIsIssuing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copyResult, setCopyResult] = useState<{ target: InvitationView; success: boolean } | null>(null);

  useEffect(() => {
    const close = () => { setMode(undefined); setInvitation(null); setCopyResult(null); setNotice(''); };
    window.addEventListener('pagehide', close);
    return () => window.removeEventListener('pagehide', close);
  }, []);

  useEffect(() => {
    if (!invitation) return;
    const remaining = Date.parse(invitation.expiresAt) - Date.now();
    const timer = window.setTimeout(() => { setInvitation(null); setCopyResult(null); }, Math.max(0, remaining));
    return () => window.clearTimeout(timer);
  }, [invitation]);

  const issueInvitation = async () => {
    if (!householdKey || (scope && (getClientSessionScope() !== scope || isClientSessionWriteBlocked(scope)))) return;
    setMode(undefined);
    setIsIssuing(true);
    setError(null);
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

  function toggle() {
    if (!scope) return void issueInvitation();
    setInvitation(null);
    setCopyResult(null);
    setNotice('');
    setError(null);
    setMode(mode ? undefined : 'choose');
  }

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
          onClick={toggle}
          aria-expanded={scope ? !!mode : undefined}
          disabled={isIssuing || !householdKey}
          className="winter-dialog-primary min-h-10 shrink-0 rounded-lg px-3 text-sm font-medium text-white disabled:bg-slate-300"
        >
          {isIssuing ? '생성 중...' : mode ? '닫기' : invitation ? '새로 생성' : '코드 생성'}
        </button>
      </div>

      {scope && mode === 'choose' && (
        <div className="mt-3 grid grid-cols-2 gap-2 text-sm font-semibold">
          <button type="button" className="min-h-11 rounded-xl bg-emerald-50 text-emerald-900"
            onClick={() => void issueInvitation()}>새 가구원 초대</button>
          <button type="button" className="min-h-11 rounded-xl bg-slate-100 text-slate-800"
            onClick={() => setMode('existing')}>기존 가구원 연결</button>
        </div>
      )}
      {scope && mode === 'existing' && (
        <div className="mt-3 text-sm text-slate-800">
          <ExistingMemberInvitation scope={scope} onClose={() => setMode(undefined)}
            onDone={message => { setMode(undefined); setNotice(message); }} />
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
      {error && <p className="mt-2 text-sm text-red-500">{error}</p>}
    </div>
  );
}
