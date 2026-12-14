'use client';

import { createContext, useContext, useEffect, useState, useSyncExternalStore } from 'react';
import { readStartupDisplayMode } from '@/features/access-household/application/startupDisplayMode';
import { isAndroidHostAvailable } from '@/platform/android-host/androidHostBridge';

const StartupDisplayReady = createContext(true);
export const STARTUP_MINIMUM_DISPLAY_MS = 3_000;
const subscribe = () => () => {};
const serverDisplayMode = () => 'pending' as const;

// 관리자 선택은 새 문서에서 적용됩니다. hydration 전에는 HTML 스크립트가 같은 정책을 적용합니다.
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
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (mode === 'admin') return;
    const remaining = STARTUP_MINIMUM_DISPLAY_MS - (nativeStartupElapsed() ?? 0);
    if (remaining <= 0) {
      setReady(true);
      return;
    }
    const timer = window.setTimeout(() => setReady(true), Math.ceil(remaining));
    return () => window.clearTimeout(timer);
  }, [mode]);
  return <StartupDisplayReady.Provider value={mode === 'admin' || ready}>{children}</StartupDisplayReady.Provider>;
}

export const useStartupDisplayReady = () => useContext(StartupDisplayReady);
