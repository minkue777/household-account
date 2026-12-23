'use client';

import Image from 'next/image';
import { useState, useSyncExternalStore } from 'react';
import brandIcon from '@/assets/startup-illustration.webp';
import { useHousehold } from '@/contexts/HouseholdContext';
import { subscribeSignedInMembershipCache } from '@/features/access-household/application/signedInMembershipCache';
import { readStartupHouseholdName, STARTUP_DISPLAY_SCRIPT, STARTUP_HOUSEHOLD_NAME_SCRIPT } from '@/features/access-household/application/startupHouseholdName';
import { useStartupDisplayMode } from '@/contexts/StartupDisplayContext';

export default function StartupScreen() {
  const displayMode = useStartupDisplayMode();
  const [illustrationReady, setIllustrationReady] = useState(false);
  const { household, sessionState } = useHousehold();
  const lastHouseholdName = useSyncExternalStore(subscribeSignedInMembershipCache, readStartupHouseholdName, readStartupHouseholdName);
  const householdName = household?.name ?? (sessionState === 'resolving' ? lastHouseholdName : '');
  const title = householdName || '모두의 가계부';

  return (
    <div role="status" aria-busy="true" data-startup-screen data-startup-handoff="elapsed-v1" data-startup-mode={displayMode} suppressHydrationWarning className="fixed inset-x-0 top-0 flex h-[100dvh] items-center justify-center overflow-hidden p-6">
      <div className="startup-sky-edge" aria-hidden="true" />
      <div className="startup-iphone-poster" aria-hidden="true" data-startup-name={householdName || undefined} suppressHydrationWarning />
      <script suppressHydrationWarning dangerouslySetInnerHTML={{ __html: STARTUP_DISPLAY_SCRIPT }} />
      <div className="startup-village" aria-hidden="true" />
      <div className="startup-brand flex max-w-full flex-col items-center text-center">
        <h1 suppressHydrationWarning className="startup-title order-2 max-w-full break-words">{title}</h1>
        <p className="startup-subtitle order-3">가계부 · 자산관리</p>
        <div className={`startup-illustration-frame relative order-1 max-w-full bg-contain bg-center bg-no-repeat ${illustrationReady ? '' : 'bg-startup-illustration'}`}>
          {/* 그림 자리와 두 줄이 준비된 다음, 원본을 기다리지 않고 이름과 미리보기를 함께 공개합니다. */}
          <script suppressHydrationWarning data-startup-household-name dangerouslySetInnerHTML={{ __html: STARTUP_HOUSEHOLD_NAME_SCRIPT }} />
          <Image
            src={brandIcon}
            alt=""
            width={1345}
            height={1169}
            priority
            unoptimized
            onLoad={() => setIllustrationReady(true)}
            className="startup-illustration absolute inset-0 h-full w-full object-contain"
          />
        </div>
      </div>
      <div aria-hidden="true" className="startup-dots absolute flex gap-2">
        <span /><span /><span />
      </div>
      <span className="startup-status sr-only text-gray-500">로딩중...</span>
    </div>
  );
}
