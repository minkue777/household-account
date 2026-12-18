'use client';

import { lazy, Suspense, useEffect, useState } from 'react';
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
import { getClientSessionScope } from '@/composition/clientSessionScope';

const DevicePrivacySettings = lazy(() => import('@/components/settings/DevicePrivacySettings'));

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
  const { currentMember, household, adminHouseholdView, isSessionVerified } = useHousehold();
  const session = getClientSessionScope();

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

          {isSessionVerified && !adminHouseholdView && household?.devicePilot && currentMember &&
            session?.accessMode === 'member' && session.householdId === household.id && session.memberId === currentMember.id && (
            <Suspense key={JSON.stringify([session.principalUid, session.sessionGeneration])} fallback={null}>
              <DevicePrivacySettings householdId={household.id} memberId={currentMember.id} />
            </Suspense>
          )}

          {appVersionLabel && (
            <div className="px-1 pb-2 pt-1 text-center text-xs text-slate-500">
              {appVersionLabel}
            </div>
          )}
        </div>
      </div>
    </main>
  );
}
