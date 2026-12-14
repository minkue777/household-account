'use client';

import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { isAndroidHostAvailable, requestAndroidHost } from '@/platform/android-host/androidHostBridge';
import { nativeStartupElapsed } from './StartupDisplayContext';

const StartupHandoffCheck = createContext<() => void>(() => {});
const StartupComplete = createContext(false);

/** 인증 대기에서 원장 대기로 바뀌는 동안에는 시작 화면이 끝난 것이 아닙니다. */
export function StartupHandoff({ children }: { children: React.ReactNode }) {
  const mounted = useRef(false);
  const [complete, setComplete] = useState(false);
  const frame = useRef<number | null>(null);

  const scheduleCheck = useCallback(() => {
    if (!mounted.current || complete) return;
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      if (!mounted.current || document.querySelector('[data-startup-screen]')) return;
      setComplete(true);
      if (nativeStartupElapsed() === undefined &&
          !(window.__HOUSEHOLD_NATIVE_STARTUP__ === true && isAndroidHostAvailable())) return;
      void requestAndroidHost('startup.content-ready', {}).catch(() => {
        // Web 화면은 그대로 사용하며 Native가 문서 오류·전환 실패를 처리합니다.
      });
    });
  }, [complete]);

  useEffect(() => {
    mounted.current = true;
    scheduleCheck();
    return () => {
      mounted.current = false;
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      frame.current = null;
    };
  }, [scheduleCheck]);

  return (
    <StartupHandoffCheck.Provider value={scheduleCheck}>
      <StartupComplete.Provider value={complete}>{children}</StartupComplete.Provider>
    </StartupHandoffCheck.Provider>
  );
}

export const useStartupComplete = () => useContext(StartupComplete);

export function useStartupLoading() {
  const scheduleCheck = useContext(StartupHandoffCheck);
  useEffect(() => () => scheduleCheck(), [scheduleCheck]);
}
