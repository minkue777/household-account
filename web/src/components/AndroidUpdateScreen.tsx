'use client';

import { useEffect, useState } from 'react';
import Image from 'next/image';
import { ArrowRight, Download, RefreshCw } from 'lucide-react';
import illustration from '@/assets/startup-illustration.webp';
import { AndroidBridge } from '@/lib/bridges/androidBridge';
import AppLoadingScreen from './AppLoadingScreen';

const minimum = '2.1.0';
const primaryAction = 'mt-5 flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-[#086348] font-semibold text-white';
type Decision = 'checking' | 'allowed' | 'failed' | { installed: string };

function checkVersion(version: string | null): Decision {
  const installed = version?.trim();
  if (!installed || !/^\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(installed)) return 'failed';
  const parts = installed.split('.').map(Number);
  const required = minimum.split('.').map(Number);
  for (let i = 0; i < required.length; i++) {
    if (parts[i] !== required[i]) return parts[i] < required[i] ? { installed } : 'allowed';
  }
  return 'allowed';
}

/** 설치된 앱은 문서가 살아 있는 동안 바뀌지 않습니다. 화면 이동 때는 재검사하지 않습니다. */
export function useAndroidUpdateScreen() {
  // 업데이트 저장소를 지정하지 않은 개인 설치에는 다른 가구의 APK를 안내하지 않습니다.
  const repository = process.env.NEXT_PUBLIC_ANDROID_UPDATE_REPOSITORY?.trim();
  const [decision, setDecision] = useState<Decision>(repository ? 'checking' : 'allowed');

  useEffect(() => {
    if (decision !== 'checking') return;
    if (!AndroidBridge.isAvailable()) {
      setDecision('allowed');
      return;
    }
    let active = true;
    void AndroidBridge.getAppVersion().then(checkVersion).catch(() => 'failed' as const)
      .then(result => { if (active) setDecision(result); });
    return () => { active = false; };
  }, [decision]);

  if (decision === 'allowed') return null;
  if (decision === 'checking') return <AppLoadingScreen />;
  const failed = decision === 'failed';
  return (
    <main className="grid min-h-[100dvh] place-items-center bg-gradient-to-b from-[#e0edfa] to-[#f3f6fc] px-5 py-8 text-[#192c40]">
      <section className="w-full max-w-sm overflow-hidden rounded-3xl bg-white shadow-[0_12px_34px_#1639611c]">
        <div className="flex items-center justify-between gap-2 bg-[#163759] bg-[url('/winter/night.svg')] bg-cover px-5 py-4">
          <div className="pb-4">
            <p className="text-sm font-semibold text-[#ffe5a5]">모두의 가계부</p>
            <h1 className="mt-2 break-keep text-[clamp(21px,6.7vw,26px)] leading-tight text-white [font-family:var(--font-startup-title)]">
              {failed ? '버전 확인이 안 돼요' : '업데이트가 필요해요'}
            </h1>
          </div>
          <Image alt="" src={illustration} unoptimized className="w-[43%] shrink-0" />
        </div>
        <div className="p-5 text-center">
          {!failed && (
            <div className="flex items-center justify-evenly gap-2">
              <p className="text-sm text-slate-600">현재 버전<strong className="mt-0.5 block text-xl text-slate-700">{decision.installed}</strong></p>
              <ArrowRight aria-hidden className="text-slate-400" size={20} />
              <p className="text-sm text-[#09654e]">필수 버전<strong className="mt-0.5 block text-xl">{minimum}</strong></p>
            </div>
          )}
          <p className="mt-4 text-[15px] leading-6 text-slate-600 [word-break:keep-all]">
            {failed ? '가계부를 열려면 앱 버전을 다시 확인해 주세요.' : <>
              기존 앱을 삭제하지 마세요.<br />받은 파일을 열어 ‘업데이트’를 누르고<br />가계부를 다시 열어 주세요.
            </>}
          </p>
          {failed && (
            <button type="button" onClick={() => setDecision('checking')} className={primaryAction}>
              <RefreshCw size={18} aria-hidden />다시 확인
            </button>
          )}
          <a href={`https://github.com/${repository}/releases/download/v${minimum}/household-account-v${minimum}.apk`}
            className={failed ? 'mt-2 flex min-h-11 items-center justify-center gap-2 text-sm font-semibold text-[#086348]' : primaryAction}>
            <Download size={18} aria-hidden />{minimum} 다운로드
          </a>
        </div>
      </section>
    </main>
  );
}
