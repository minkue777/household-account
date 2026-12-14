'use client';

import { useStartupLoading } from '@/contexts/StartupHandoff';
import StartupScreen from './StartupScreen';

export default function AppLoadingScreen() {
  const phase = useStartupLoading();
  if (phase === 'complete') {
    return <div role="status" aria-busy="true" className="p-6 text-center text-sm text-slate-500">불러오는 중…</div>;
  }
  if (phase === 'shared') return <span hidden data-startup-wait />;
  return <StartupScreen />;
}
