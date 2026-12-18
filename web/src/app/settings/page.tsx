'use client';

import { useEffect, useState } from 'react';
import { House, LogOut } from 'lucide-react';
import WinterPageHeader from '@/components/WinterPageHeader';
import { useCategoryContext } from '@/contexts/CategoryContext';
import { useHousehold } from '@/contexts/HouseholdContext';
import NotificationSettings from '@/components/NotificationSettings';
import { isIOS } from '@/lib/pushNotificationService';
import {
  CardSettings,
  CategorySettings,
  MerchantRuleSettings,
  QuickEditOverlaySettings,
  RecurringExpenseSettings,
  InvitationSettings,
  ShortcutSettings,
} from '@/components/settings';
import { AndroidBridge } from '@/lib/bridges/androidBridge';
import { useDeviceMemberSession } from '@/components/settings/useDeviceMemberSession';
import { getClientSessionScope, type ClientSessionScope } from '@/composition/clientSessionScope';

const checkMessages = {
  checking: '저장된 정보를 확인하고 있습니다…',
  verified: '저장된 정보로 카테고리를 열었습니다.',
  new: '이번에 새로 연결됐습니다. 앱을 완전히 종료한 뒤 다시 확인해 주세요.',
  missing: '이 휴대폰에 저장된 연결 정보가 없습니다.',
  failed: '확인하지 못했습니다. 인터넷 연결을 확인하고 다시 시도해 주세요.',
};

function VersionCheck({ scope, label }: { scope: ClientSessionScope; label: string }) {
  const [status, setStatus] = useState<keyof typeof checkMessages>();
  async function check() {
    setStatus('checking');
    try {
      const { checkStoredConnection } = await import('@/platform/privacy/recoverySession');
      const result = await checkStoredConnection(scope);
      if (getClientSessionScope() === scope) setStatus(result);
    } catch {
      if (getClientSessionScope() === scope) setStatus('failed');
    }
  }
  return (
    <>
      <button type="button" className="min-h-11 px-4" onClick={check} disabled={status === 'checking'}
        aria-label={label + ', 저장된 연결 확인'}>{label}</button>
      {status && <p role="status" className="text-sm text-slate-700">{checkMessages[status]}</p>}
    </>
  );
}

function LogoutButton() {
  const { logout, sessionError } = useHousehold();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);

  async function handleLogout() {
    setPending(true);
    setFailed(false);
    try {
      await logout();
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="max-w-[50%]">
      <button
        type="button"
        disabled={pending}
        onClick={handleLogout}
        className="-mr-2 ml-auto flex min-h-11 items-center gap-1.5 rounded-lg px-2 text-sm font-medium text-[#546779] hover:bg-slate-100 active:bg-slate-200"
      >
        <LogOut aria-hidden size={16} strokeWidth={1.8} />
        {pending ? '로그아웃 중…' : '로그아웃'}
      </button>
      {failed && <p role="alert" className="text-sm text-red-700">{sessionError || '로그아웃하지 못했습니다. 다시 시도해 주세요.'}</p>}
    </div>
  );
}

export default function SettingsPage() {
  const { isLoading } = useCategoryContext();
  const { currentMember, household } = useHousehold();
  const scope = useDeviceMemberSession();

  const [isIOSDevice, setIsIOSDevice] = useState(false);
  const [appVersionLabel, setAppVersionLabel] = useState<string | null>(null);

  useEffect(() => {
    setIsIOSDevice(isIOS());
    if (!AndroidBridge.isAvailable()) return;
    setAppVersionLabel('현재 앱 버전: 알 수 없음');
    void AndroidBridge.getAppVersion()
      .then((version) => setAppVersionLabel(`현재 앱 버전: ${version?.trim() || '알 수 없음'}`))
      .catch(() => setAppVersionLabel('현재 앱 버전: 알 수 없음'));
  }, []);

  if (isLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <div className="text-slate-400">로딩 중...</div>
      </div>
    );
  }

  return (
    <main className="winter-page min-h-screen px-4 md:px-6 lg:px-8">
      <div className="mx-auto max-w-2xl">
        <WinterPageHeader title="설정" />

        <div key={JSON.stringify([household?.id, currentMember?.id])} className="space-y-4">
          {currentMember && (
            <div className="winter-postcard flex items-center gap-3 rounded-2xl px-4 pb-4 pt-3 shadow-sm">
              <img src="/winter/robin-stamp.svg" alt="" width="54" height="58"
                className="w-[clamp(44px,14vw,56px)] shrink-0 -rotate-6 drop-shadow-sm" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-xl font-bold tracking-tight text-[#193650]">{currentMember.name}</p>
                <p className="mt-0.5 flex items-center gap-1 text-sm text-[#546779]">
                  <House aria-hidden size={14} className="shrink-0" strokeWidth={1.8} />
                  <span className="truncate">{household?.name || '가계부'}</span>
                </p>
              </div>
              <LogoutButton />
            </div>
          )}

          <div className="divide-y divide-[#e6edf1] overflow-hidden rounded-2xl bg-white py-1 shadow-sm">
            <CardSettings
              householdId={household?.id}
              ownerMemberId={currentMember?.id}
              ownerName={currentMember?.name}
            />
            <CategorySettings />
            <MerchantRuleSettings />
            <RecurringExpenseSettings />
          </div>

          <div className="divide-y divide-[#e6edf1] overflow-hidden rounded-2xl bg-white shadow-sm">
            <InvitationSettings />
            {isIOSDevice && <ShortcutSettings />}
            {isIOSDevice && process.env.NEXT_PUBLIC_WEB_PUSH_KEY && <NotificationSettings />}
            <QuickEditOverlaySettings
              householdId={household?.id}
              memberId={currentMember?.id}
              memberName={currentMember?.name}
            />
          </div>

          {appVersionLabel && (
            <div className="px-1 pb-2 pt-1 text-center text-xs text-slate-500">
              {scope ? <VersionCheck key={scope.sessionGeneration} scope={scope} label={appVersionLabel} /> : appVersionLabel}
            </div>
          )}
        </div>
      </div>
    </main>
  );
}
