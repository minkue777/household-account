'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Copy, ExternalLink, KeyRound } from 'lucide-react';
import {
  isShortcutProject,
  shortcutAutoInstallUrl,
  shortcutConnectionValue,
  shortcutCredentials,
  shortcutRunUrl,
} from '@/features/payment-capture/application/shortcutCredentials';
import sharedShortcut from '@/features/payment-capture/application/sharedShortcut.json';
import { HouseholdCommandError, type ShortcutCredentialIssueResult } from '@/platform/functions-api';
import { firebaseRuntimeProjectId } from '@/platform/firebase/firebaseEmulatorConfig';
import { useAppDialog } from '@/contexts/AppDialogContext';
import ShortcutAutomationGuide from './ShortcutAutomationGuide';

type CredentialStatus = Awaited<ReturnType<typeof shortcutCredentials.status>>;
type Connection = Extract<Awaited<ReturnType<typeof shortcutCredentials.prepareConnection>>, { kind: 'prepared' }>;
type IssuedCredential = Extract<ShortcutCredentialIssueResult, { kind: 'issued' }>;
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
  const autoInstallUrl = shortcutAutoInstallUrl(firebaseRuntimeProjectId);
  const connectButton = useRef<HTMLButtonElement>(null);
  const [pending, setPending] = useState<Connection | null>(null);
  const [connected, setConnected] = useState(false);
  const invalidProject = !isShortcutProject(firebaseRuntimeProjectId);
  const [status, setStatus] = useState<CredentialStatus | null>(null);
  const [installation, setInstallation] = useState<{ value: string; copied: boolean } | null>(null);
  const [loading, setLoading] = useState(true);
  const [operation, setOperation] = useState<'issue' | 'copy' | 'connect' | null>(null);
  const working = operation !== null;
  const [error, setError] = useState<string | null>(null);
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

  // 단축어를 열었다는 사실만으로 연결을 확정하지 않고 복귀 시 발급 상태를 확인합니다.
  useEffect(() => {
    if (working || (!pending && (!installation || !active))) return;
    let generation = 0;
    let busy = false;
    const onReturn = async () => {
      if (document.visibilityState !== 'visible') {
        generation++;
        busy = false;
        return;
      }
      if (busy) return;
      busy = true;
      const request = generation;
      try {
        const next = await shortcutCredentials.status();
        if (request !== generation) return;
        if (pending) {
          // 새 단축어가 저장값을 다시 읽고 서버 인증까지 마쳐야 사용 시각이 생깁니다.
          const issued = next.kind === 'found' && next.credential.status === 'active' &&
            next.credential.credentialId !== active?.credentialId;
          const verified = issued && Boolean(next.credential.lastUsedAt);
          setStatus(next);
          setPending(null);
          setConnected(verified);
          setError(verified ? null : issued
            ? '연결을 완료하지 못했어요. 단축어 실행이 끝난 뒤 ‘다시 연결’을 눌러 주세요.'
            : `연결을 완료하지 못했어요. 단축어를 찾을 수 없다면 이름이 ‘${sharedShortcut.name}’인지 확인해 주세요.`);
        } else if (next.kind !== 'found' || next.credential.status !== 'active' ||
            next.credential.credentialId !== active?.credentialId || next.credential.lastUsedAt) {
          setInstallation(null);
          setStatus(next);
        }
      } catch {
        if (pending && request === generation) {
          setPending(null);
          setStatus(null);
          setError('연결 상태를 확인하지 못했어요. 다시 시도해 주세요.');
        }
      } finally {
        if (request === generation) busy = false;
      }
    };
    document.addEventListener('visibilitychange', onReturn);
    window.addEventListener('pageshow', onReturn);
    return () => {
      generation++;
      document.removeEventListener('visibilitychange', onReturn);
      window.removeEventListener('pageshow', onReturn);
    };
  }, [active, installation, pending, working]);

  const connect = async () => {
    if (!status || working) return;
    setError(null);
    try {
      // Safari가 서버 응답 뒤의 전환을 막으면 다음 탭에서는 대기 없이 바로 실행합니다.
      let next = pending;
      if (!next || Date.parse(next.expiresAt) <= Date.now()) {
        setPending(null);
        if (active) {
          const confirmed = await showConfirm({
            title: '단축어 다시 연결',
            message: '새 단축어가 연결되면 이전 단축어는 결제를 등록할 수 없습니다.',
            confirmLabel: '다시 연결',
          });
          if (!confirmed || !connectButton.current) return;
        }
        setConnected(false);
        setOperation('connect');
        const result = await shortcutCredentials.prepareConnection(active);
        if (!connectButton.current) return;
        if (result.kind !== 'prepared' || !(Date.parse(result.expiresAt) > Date.now())) {
          await refresh();
          setError('연결 요청이 만료되었어요. 다시 시도해 주세요.');
          return;
        }
        next = result;
      }
      const url = shortcutRunUrl(next.code);
      if (!url) {
        setError('단축어 연결 정보를 확인하지 못했어요. 다시 시도해 주세요.');
        return;
      }
      setPending(next);
      const link = document.createElement('a');
      link.href = url;
      link.rel = 'noreferrer';
      link.click();
    } catch (caught) {
      if (caught instanceof HouseholdCommandError && caught.code === 'CREDENTIAL_VERSION_MISMATCH') {
        await refresh();
      }
      setError('단축어를 연결하지 못했어요. 다시 시도해 주세요.');
    } finally {
      setOperation(null);
    }
  };

  const prepareInstallation = async (result: IssuedCredential, copying: Promise<boolean>) => {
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

  return (
    <section className="p-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5" data-testid="shortcut-settings-header">
        <KeyRound aria-hidden className="h-5 w-5 shrink-0 text-[#126047]" strokeWidth={1.8} />
        <div className="min-w-0 flex-1">
          <h2 className="break-keep text-[15px] font-semibold text-slate-800">iPhone 결제 자동 등록</h2>
          <p className="break-keep text-balance text-[13px] text-slate-500">iOS 27부터 지원합니다.</p>
        </div>
        {!autoInstallUrl && !loading && (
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
      </div>

      {autoInstallUrl && (
        <>
          <div className="mt-3 grid grid-cols-2 gap-2">
            <a
              href={autoInstallUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex min-h-11 items-center justify-center gap-1.5 rounded-lg border border-emerald-900/20 bg-white text-sm font-medium text-[#126047]"
            >
              <ExternalLink aria-hidden className="h-4 w-4" /> 단축어 설치
            </a>
            <button
              ref={connectButton}
              type="button"
              disabled={loading || working}
              onClick={() => void (status ? connect() : refresh())}
              className="winter-dialog-primary min-h-11 rounded-lg text-sm font-medium text-white disabled:bg-slate-300"
            >
              {loading ? '확인 중...' : !status ? '다시 시도' : working ? '연결 중...' :
                pending ? '단축어 열기' : active ? '다시 연결' : '자동 연결'}
            </button>
          </div>
          {connected && <p role="status" className="mt-2 text-sm text-[#126047]">단축어가 연결됐어요.</p>}
        </>
      )}

      {installation && (
        <div className="mt-3 rounded-xl border border-emerald-900/15 bg-[#f2f7f5] p-3">
          <p aria-live="polite" className="break-keep text-sm font-medium text-slate-700">
            {installation.copied ? '연결 정보를 복사했어요.' : '복사하지 못했어요. ‘연결 정보 복사’를 눌러 주세요.'}
          </p>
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

      {(autoInstallUrl || active) && <ShortcutAutomationGuide autoConnect={Boolean(autoInstallUrl)} />}
      {error && <p role="alert" className="mt-3 break-keep text-sm text-red-700">{error}</p>}
    </section>
  );
}
