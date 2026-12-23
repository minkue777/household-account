'use client';

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { usePathname } from 'next/navigation';
import StartupScreen from '@/components/StartupScreen';
import { rememberIphoneStartupInset } from '@/features/access-household/application/startupDisplayMode';
import { Platform } from '@/lib/utils/platform';
import { isAndroidHostAvailable, requestAndroidHost } from '@/platform/android-host/androidHostBridge';
import { nativeStartupElapsed } from './StartupDisplayContext';

const StartupHandoffCheck = createContext<() => void>(() => {});
const StartupPhase = createContext<'local' | 'shared' | 'complete'>('local');

/** 인증 대기에서 원장 대기로 바뀌는 동안에는 시작 화면이 끝난 것이 아닙니다. */
export function StartupHandoff({ children }: { children: React.ReactNode }) {
  const mounted = useRef(false);
  const [complete, setComplete] = useState(false);
  const frame = useRef<number | null>(null);
  const pathname = usePathname();
  // 홈에서는 인증과 원장 조회가 서로 다른 컴포넌트에서 이어집니다.
  // 두 단계가 교대해도 같은 그림과 애니메이션을 유지합니다.
  const shared = pathname === '/' || pathname === '/income';

  // 설치 앱의 첫 HTML부터 지정한 상태 표시줄 색은 시작 그림에만 사용합니다.
  useLayoutEffect(() => {
    if (!complete && document.querySelector('[data-startup-ios]')) return;
    const theme = document.querySelector<HTMLMetaElement>('meta[name="theme-color"][media="(display-mode: standalone)"]');
    if (theme) theme.content = '#ffffff';
  }, [complete]);

  const scheduleCheck = useCallback(() => {
    if (!mounted.current || complete) return;
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      if (!mounted.current || document.querySelector(shared ? '[data-startup-wait]' : '[data-startup-screen]')) return;
      setComplete(true);
    });
  }, [complete, shared]);

  useEffect(() => {
    if (complete && Platform.isIOSPWA()) rememberIphoneStartupInset();
  }, [complete]);

  // 공통 시작 화면이 실제 DOM에서 내려간 뒤에만 네이티브에 인계합니다.
  useEffect(() => {
    if (!complete || (nativeStartupElapsed() === undefined &&
        !(window.__HOUSEHOLD_NATIVE_STARTUP__ === true && isAndroidHostAvailable()))) return;
    void requestAndroidHost('startup.content-ready', {}).catch(() => {
      // Web 화면은 그대로 사용하며 Native가 문서 오류·전환 실패를 처리합니다.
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
      <StartupPhase.Provider value={complete ? 'complete' : shared ? 'shared' : 'local'}>
        {!complete && shared && <StartupScreen />}
        {children}
      </StartupPhase.Provider>
    </StartupHandoffCheck.Provider>
  );
}

export function useStartupLoading() {
  const scheduleCheck = useContext(StartupHandoffCheck);
  useEffect(() => () => scheduleCheck(), [scheduleCheck]);
  return useContext(StartupPhase);
}
