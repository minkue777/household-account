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
    <div role="status" aria-busy="true" data-startup-screen data-startup-handoff="elapsed-v1" data-startup-mode={displayMode} suppressHydrationWarning>
      <script suppressHydrationWarning dangerouslySetInnerHTML={{ __html: STARTUP_DISPLAY_SCRIPT }} />
      <div className="startup-village" aria-hidden="true" />
      <div className="startup-brand">
        <h1 suppressHydrationWarning className="startup-title">{title}</h1>
        <p className="startup-subtitle">가계부 · 자산관리</p>
        <div className={`startup-illustration-frame ${illustrationReady ? '' : 'bg-startup-illustration'}`}>
          <Image
            src={brandIcon}
            alt=""
            width={1345}
            height={1169}
            priority
            unoptimized
            onLoad={() => setIllustrationReady(true)}
            className="startup-illustration"
          />
        </div>
      </div>
      <span className="startup-status sr-only">로딩중...</span>
      {/* HTML이 나뉘어 도착해도 곰과 두 줄의 글자를 한 번에 표시합니다. */}
      <script suppressHydrationWarning data-startup-household-name dangerouslySetInnerHTML={{ __html: STARTUP_HOUSEHOLD_NAME_SCRIPT }} />
    </div>
  );
}
