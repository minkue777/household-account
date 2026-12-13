'use client';

import { Suspense, useEffect } from 'react';
import { useHousehold } from '@/contexts/HouseholdContext';
import { usePathname } from 'next/navigation';
import dynamic from 'next/dynamic';
import AppLoadingScreen from './AppLoadingScreen';
import { useStartupDisplayReady } from '@/contexts/StartupDisplayContext';

const loadLogin = () => import('./HouseholdLogin');
const HouseholdLogin = dynamic(loadLogin, { loading: AppLoadingScreen });

export default function HouseholdGuard({ children }: { children: React.ReactNode }) {
  const { isLoading, isAuthenticated, sessionError, remoteSessionStatus, retrySession } = useHousehold();
  const startupDisplayReady = useStartupDisplayReady();
  const pathname = usePathname();
  const isAdmin = pathname === '/admin' || pathname.startsWith('/admin/');
  const content = <Suspense fallback={<AppLoadingScreen />}>{children}</Suspense>;

  // 로그인 화면이 필요한 경우에만 코드를 준비합니다. 실패하면 실제 표시 시 다시 불러옵니다.
  useEffect(() => {
    if (isAdmin || isLoading || isAuthenticated || sessionError || startupDisplayReady) return;
    void loadLogin().catch(() => {});
  }, [isAdmin, isLoading, isAuthenticated, sessionError, startupDisplayReady]);

  // 관리자 페이지와 게스트 페이지는 로그인 없이 접근 가능
  if (isAdmin) {
    return content;
  }

  // 홈은 조회를 병렬로 시작하고 LedgerPage가 최소 표시시간을 적용합니다.
  const isLedgerPage = pathname === '/' || pathname === '/income';
  if (isLoading || (!startupDisplayReady && !sessionError && (!isAuthenticated || !isLedgerPage))) {
    return <AppLoadingScreen />;
  }

  // 인증되지 않음
  if (!isAuthenticated) {
    return <HouseholdLogin />;
  }

  return <>
    {remoteSessionStatus === 'degraded' && sessionError && (
      <div role="alert" className="sticky top-0 z-[70] flex items-center justify-between gap-3 bg-amber-50 px-4 py-2 text-sm text-amber-950">
        <span>{sessionError}</span>
        <button type="button" className="shrink-0 font-semibold underline" onClick={() => void retrySession()}>
          다시 시도
        </button>
      </div>
    )}
    {content}
  </>;
}
