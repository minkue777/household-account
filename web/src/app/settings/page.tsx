'use client';

import { useEffect, useState } from 'react';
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
  ThemeSettings,
  InvitationSettings,
  ShortcutSettings,
} from '@/components/settings';
import { AndroidBridge } from '@/lib/bridges/androidBridge';

export default function SettingsPage() {
  const { isLoading } = useCategoryContext();
  const { currentMember, household, logout } = useHousehold();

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

        <div className="space-y-4">
          {currentMember && (
            <div className="winter-dialog-header flex items-center gap-3 rounded-2xl px-4 py-4 shadow-sm">
              <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-[#fff4d9] text-lg font-bold text-[#12563f] ring-2 ring-white/75">
                {currentMember.name[0]}
              </span>
              <div className="min-w-0">
                <p className="truncate text-lg font-semibold">{currentMember.name}</p>
                <p className="truncate text-sm text-emerald-50">{household?.name || '가계부'}</p>
              </div>
              <div aria-hidden className="winter-dialog-ornaments" />
              <button
                type="button"
                onClick={() => void logout()}
                className="min-h-11 shrink-0 rounded-lg px-1 text-sm text-emerald-50 hover:bg-white/10"
              >
                로그아웃
              </button>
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
            <ThemeSettings />
          </div>

          <div className="divide-y divide-[#e6edf1] overflow-hidden rounded-2xl bg-white shadow-sm">
            <InvitationSettings />
            {isIOSDevice && <ShortcutSettings />}
            {isIOSDevice && <NotificationSettings />}
            <QuickEditOverlaySettings
              householdId={household?.id}
              memberId={currentMember?.id}
              memberName={currentMember?.name}
            />
          </div>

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
