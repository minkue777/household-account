'use client';

import { createContext, useContext, useEffect, useState, useSyncExternalStore } from 'react';
import { readStartupDisplayMode, rememberAppPageExit } from '@/features/access-household/application/startupDisplayMode';
import { Platform } from '@/lib/utils/platform';
import { isAndroidHostAvailable } from '@/platform/android-host/androidHostBridge';

const StartupDisplayReady = createContext(true);
export const STARTUP_MINIMUM_DISPLAY_MS = 3_000;
const subscribe = () => () => {};
const serverDisplayMode = () => 'pending' as const;

// 첫 HTML과 React가 같은 문서의 표시 방식을 공유합니다.
export const useStartupDisplayMode = () => useSyncExternalStore(subscribe, readStartupDisplayMode, serverDisplayMode);

// 새 Android 앱은 첫 문서에만 탐색 직전까지 실제로 그림이 보인 시간을 전달합니다.
export function nativeStartupElapsed(): number | undefined {
  const elapsed = window.__HOUSEHOLD_STARTUP_ELAPSED_MS__;
  return typeof elapsed === 'number' && Number.isSafeInteger(elapsed) && elapsed >= 0 && isAndroidHostAvailable()
    ? elapsed + performance.now() : undefined;
}

/** 문서 시작에 한 번만 기다리며 인증·홈 데이터 조회는 동시에 진행합니다. */
export function StartupDisplayProvider({ children }: { children: React.ReactNode }) {
  const mode = useStartupDisplayMode();
  const skipMinimum = mode === 'admin' || mode === 'continuation';
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (!isAndroidHostAvailable() && !Platform.isIOSPWA()) return;
    window.addEventListener('pagehide', rememberAppPageExit);
    return () => window.removeEventListener('pagehide', rememberAppPageExit);
  }, []);
  useEffect(() => {
    if (skipMinimum) return;
    // iPhone 홈 화면 앱은 첫 문서 요청과 React 준비 시간도 3초에 포함합니다.
    const elapsed = Platform.isIOSPWA() ? performance.now() : (nativeStartupElapsed() ?? 0);
    const remaining = STARTUP_MINIMUM_DISPLAY_MS - elapsed;
    if (remaining <= 0) {
      setReady(true);
      return;
    }
    const timer = window.setTimeout(() => setReady(true), Math.ceil(remaining));
    return () => window.clearTimeout(timer);
  }, [skipMinimum]);
  return <StartupDisplayReady.Provider value={skipMinimum || ready}>{children}</StartupDisplayReady.Provider>;
}

export const useStartupDisplayReady = () => useContext(StartupDisplayReady);
