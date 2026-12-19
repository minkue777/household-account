'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Copy, ExternalLink, KeyRound } from 'lucide-react';
import {
  isShortcutProject,
  shortcutConnectionValue,
  shortcutCredentials,
} from '@/features/payment-capture/application/shortcutCredentials';
import sharedShortcut from '@/features/payment-capture/application/sharedShortcut.json';
import type { ShortcutCredentialIssueResult } from '@/platform/functions-api';
import { firebaseRuntimeProjectId } from '@/platform/firebase/firebaseEmulatorConfig';
import { useAppDialog } from '@/contexts/AppDialogContext';
import ShortcutAutomationGuide from './ShortcutAutomationGuide';

type CredentialStatus = Awaited<ReturnType<typeof shortcutCredentials.status>>;
type IssuedCredential = Extract<ShortcutCredentialIssueResult, { kind: 'issued' }>;
const checkMessages = {
  waiting: '단축어 실행 후 가계부로 돌아오세요.',
  verified: '서버 인증을 확인했어요.',
  missing: '새 인증 요청이 없어요.',
};
const setupHint = '단축어의 첫 ‘텍스트’에 SETUP이 남아 있으면 복사한 연결 정보 한 줄로 바꾸세요.';
const cardStatus = {
  recorded: '카드 앱 알림 처리 확인',
  unregistered: '카드를 찾지 못했어요. 본인 카드 등록과 끝 번호를 확인하세요.',
  unsupported: '알림을 받았지만 지출을 등록하지 못했어요. 제목과 본문을 확인하세요.',
  review: '카드 알림 처리 결과를 지출 내역에서 확인하세요.',
};

function messageOf(error: unknown): string {
  return error instanceof Error
    ? error.message
    : '단축어 인증 정보를 처리하지 못했습니다.';
}

function installationValue(result: IssuedCredential) {
  return shortcutConnectionValue(result.rawCredential, firebaseRuntimeProjectId);
}

// Safari에서는 탭한 시점에 복사를 요청하고, 발급 응답이 오면 값을 채운다.
async function copyIssuedKey(request: Promise<ShortcutCredentialIssueResult>): Promise<boolean> {
  try {
    if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
      const text = request.then(result => {
        const value = result.kind === 'issued' && installationValue(result);
        if (!value) throw new Error('KEY_NOT_ISSUED');
        return new Blob([value], { type: 'text/plain' });
      });
      // 권한 거절로 브라우저가 값을 읽지 않는 경우에도 거절된 Promise를 방치하지 않는다.
      void text.catch(() => {});
      await navigator.clipboard.write([new ClipboardItem({ 'text/plain': text })]);
    } else {
      const result = await request;
      const value = result.kind === 'issued' && installationValue(result);
      if (!value) return false;
      await navigator.clipboard.writeText(value);
    }
    return true;
  } catch {
    return false;
  }
}

export default function ShortcutSettings() {
  const { showConfirm } = useAppDialog();
  const invalidProject = !isShortcutProject(firebaseRuntimeProjectId);
  const [status, setStatus] = useState<CredentialStatus | null>(null);
  const [installation, setInstallation] = useState<{ value: string; copied: boolean } | null>(null);
  const [loading, setLoading] = useState(true);
  const [operation, setOperation] = useState<'issue' | 'copy' | null>(null);
  const working = operation !== null;
  const [error, setError] = useState<string | null>(null);
  const [check, setCheck] = useState<keyof typeof checkMessages | null>(null);
  const [checkFailed, setCheckFailed] = useState(false);
  // iOS가 탭한 링크를 처리할 때까지 안내를 유지하고 인증 결과가 오면 갱신합니다.
  const [nameHelpOpen, setNameHelpOpen] = useState(false);
  const checking = useRef<{ id: string; lastUsedAt?: string } | null>(null);
  const active = status?.kind === 'found' && status.credential.status === 'active'
    ? status.credential : null;

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setStatus(await shortcutCredentials.status());
    } catch (caught) {
      setError(messageOf(caught));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // 단축어 앱을 다녀왔을 때만 재조회한다. 키 발급이나 링크 클릭은 수신 증거가 아니다.
  useEffect(() => {
    if (!active || working) return;
    let generation = 0;
    let busy = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    async function verify(firstAttempt: boolean) {
      if (busy) return;
      busy = true;
      const request = generation;
      const pending = checking.current;
      try {
        const next = await shortcutCredentials.status();
        if (request !== generation || pending !== checking.current) return;
        setCheckFailed(false);
        const current = next.kind === 'found' && next.credential.status === 'active' ? next.credential : null;
        if (pending && current?.credentialId === pending.id &&
            current.lastUsedAt === pending.lastUsedAt && firstAttempt) {
          retry = setTimeout(() => void verify(false), 2400);
          return;
        }
        if (pending) {
          const verified = current?.credentialId === pending.id && current.lastUsedAt &&
            current.lastUsedAt !== pending.lastUsedAt;
          setCheck(verified ? 'verified' : 'missing');
          setNameHelpOpen(!verified);
          checking.current = null;
        } else if (current?.credentialId !== active?.credentialId) {
          setCheck(null);
          setNameHelpOpen(false);
        }
        if (current?.credentialId !== active?.credentialId || current?.lastUsedAt) {
          setInstallation(null);
        }
        setStatus(next);
      } catch {
        if (request === generation && pending === checking.current) {
          setCheckFailed(true);
        }
      } finally {
        if (request === generation) busy = false;
      }
    }
    function reset() {
      generation += 1;
      busy = false;
      clearTimeout(retry);
    }
    function onReturn() {
      if (document.visibilityState !== 'visible') { reset(); return; }
      clearTimeout(retry);
      void verify(true);
    }
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      reset();
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [active, working]);

  const prepareInstallation = async (result: IssuedCredential, copying: Promise<boolean>) => {
    checking.current = null;
    setCheckFailed(false);
    setCheck(null);
    setNameHelpOpen(false);
    setInstallation(null);
    setStatus({
      kind: 'found',
      credential: {
        credentialId: result.credentialId,
        credentialVersion: result.credentialVersion,
        status: 'active',
        masked: true,
        issuedAt: result.issuedAt,
      },
    });
    const value = installationValue(result);
    if (!value) {
      setError('연결 정보 형식이 올바르지 않아 복사하지 않았습니다. 가계부 관리자에게 문의하세요.');
      return;
    }
    const copied = await copying;
    setInstallation({ value, copied });
    if (copied) window.open(sharedShortcut.installUrl, '_blank', 'noopener,noreferrer');
  };

  const issue = async () => {
    setOperation('issue');
    setError(null);
    try {
      const request = shortcutCredentials.issue();
      const copying = copyIssuedKey(request);
      const result = await request;
      if (result.kind === 'issued') {
        await prepareInstallation(result, copying);
      } else {
        await refresh();
        setError('이미 발급된 키는 다시 복사할 수 없습니다. 필요하면 재발급해 주세요.');
      }
    } catch (caught) {
      setError(messageOf(caught));
    } finally {
      setOperation(null);
    }
  };

  const reissue = async () => {
    if (status?.kind !== 'found') return;
    const confirmed = await showConfirm({
      title: '단축어 키 재발급',
      message: '재발급하면 이전 키는 즉시 사용할 수 없습니다. 새로 발급할까요?',
      confirmLabel: '재발급',
      variant: 'danger',
    });
    if (!confirmed) return;
    setOperation('issue');
    setError(null);
    try {
      const request = shortcutCredentials.reissue(
        status.credential.credentialId,
        status.credential.credentialVersion
      );
      const copying = copyIssuedKey(request);
      const result = await request;
      if (result.kind === 'issued') await prepareInstallation(result, copying);
      else {
        setInstallation(null);
        await refresh();
        setError('다른 요청에서 이미 재발급되었습니다. 새 키는 다시 복사할 수 없습니다.');
      }
    } catch (caught) {
      setError(messageOf(caught));
    } finally {
      setOperation(null);
    }
  };

  const copyCredential = async () => {
    if (!installation) return;
    setOperation('copy');
    setError(null);
    try {
      await navigator.clipboard.writeText(installation.value);
      setInstallation({ ...installation, copied: true });
    } catch {
      setInstallation({ ...installation, copied: false });
    } finally {
      setOperation(null);
    }
  };

  const checkResult = (checkFailed || check) && (
    <div role="status" className="mt-2 break-keep text-[13px] text-slate-700">
      <p className="font-medium">
        {checkFailed ? '연결 상태를 확인하지 못했어요. 잠시 후 다시 확인해 주세요.' : check && checkMessages[check]}
      </p>
      {!checkFailed && check === 'missing' && (
        <>
          <p>{setupHint}</p>
          <p className="mt-1 text-slate-600">
            {installation
              ? '위의 ‘연결 정보 복사’를 다시 누를 수 있어요.'
              : '이전에 발급한 연결 정보는 다시 조회할 수 없어요. 연결 정보가 없을 때만 재발급하세요.'}
          </p>
        </>
      )}
    </div>
  );

  return (
    <section className="p-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5" data-testid="shortcut-settings-header">
        <KeyRound aria-hidden className="h-5 w-5 shrink-0 text-[#126047]" strokeWidth={1.8} />
        <div className="min-w-0 flex-1">
          <h2 className="break-keep text-[15px] font-semibold text-slate-800">iPhone 결제 자동 등록</h2>
          <p className="break-keep text-balance text-[13px] text-slate-500">iOS 27 이상인지 확인해 주세요.</p>
        </div>
        {!loading && (
          <button
            type="button"
            disabled={working || invalidProject}
            title={invalidProject ? '현재 환경에서는 설치할 수 없습니다.' : undefined}
            onClick={() => void (active ? reissue() : issue())}
            className="winter-dialog-primary min-h-10 shrink-0 whitespace-nowrap rounded-lg px-3 text-sm font-medium text-white disabled:bg-slate-300"
          >
            {operation === 'issue'
              ? active
                ? '재발급 중...'
                : '발급 중...'
              : active
                ? '재발급'
                : '키 발급 및 설치'}
          </button>
        )}
        {active && (
          <div className="w-full break-keep pl-8 text-[13px] text-slate-600">
            {active.cardNotificationStatus ? cardStatus[active.cardNotificationStatus]
              : active.lastUsedAt ? '단축어 인증 확인 · 카드 앱 알림 대기'
              : '연결 확인 대기'}
            {active.cardNotificationAt && (
              <p className="mt-1 text-xs text-slate-500">
                마지막 수신 {new Date(active.cardNotificationAt).toLocaleString('ko-KR', {
                  timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
                })}
              </p>
            )}
          </div>
        )}
      </div>

      {loading && (
        <p className="mt-3 text-sm text-slate-400">상태를 확인하고 있습니다…</p>
      )}

      {installation && (
        <div className="mt-3 rounded-xl border border-emerald-900/15 bg-[#f2f7f5] p-3">
          <p aria-live="polite" className="break-keep text-sm font-medium text-slate-700">
            {installation.copied ? '연결 정보를 복사했어요.' : '복사하지 못했어요. ‘연결 정보 복사’를 눌러 주세요.'}
          </p>
          {installation.copied && (
            <p className="mt-1 break-keep text-[13px] text-slate-600">{setupHint}</p>
          )}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={working}
              onClick={() => void copyCredential()}
              className="winter-dialog-primary inline-flex min-h-10 flex-auto items-center justify-center gap-1.5 rounded-lg px-2 text-sm font-medium text-white disabled:bg-slate-400"
            >
              <Copy aria-hidden className="h-4 w-4" /> {operation === 'copy' ? '복사 중...' : '연결 정보 복사'}
            </button>
            <a
              href={sharedShortcut.installUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex min-h-10 flex-auto items-center justify-center gap-1.5 rounded-lg border border-emerald-900/20 bg-white px-2 text-sm font-medium text-[#126047]"
            >
              <ExternalLink aria-hidden className="h-4 w-4" /> 설치 화면 열기
            </a>
          </div>
        </div>
      )}

      {active?.cardNotificationStatus === 'unsupported' && (
        <p className="mt-2 break-keep text-[13px] text-slate-600">
          문의 시 알림 화면의 개인정보를 가려 주세요.
        </p>
      )}
      {active ? (
        <ShortcutAutomationGuide
          checkResult={checkResult}
          nameHelpOpen={nameHelpOpen}
          onToggleNameHelp={() => setNameHelpOpen(open => !open)}
          onCheck={() => {
            checking.current = { id: active.credentialId, lastUsedAt: active.lastUsedAt };
            setCheckFailed(false);
            setCheck('waiting');
          }}
        />
      ) : checkResult}
      {error && <p role="alert" className="mt-3 break-keep text-sm text-red-700">{error}</p>}
    </section>
  );
}
