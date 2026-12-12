'use client';

import { useCallback, useEffect, useState } from 'react';
import { Copy, ExternalLink, KeyRound } from 'lucide-react';
import {
  shortcutAuthorizationValue,
  shortcutCredentials,
} from '@/features/payment-capture/application/shortcutCredentials';
import type { ShortcutCredentialIssueResult } from '@/platform/functions-api';
import { useAppDialog } from '@/contexts/AppDialogContext';

type CredentialStatus = Awaited<ReturnType<typeof shortcutCredentials.status>>;
type IssuedCredential = Extract<ShortcutCredentialIssueResult, { kind: 'issued' }>;

function messageOf(error: unknown): string {
  return error instanceof Error
    ? error.message
    : '단축어 인증 정보를 처리하지 못했습니다.';
}

export default function ShortcutSettings() {
  const { showConfirm } = useAppDialog();
  const [status, setStatus] = useState<CredentialStatus | null>(null);
  const [oneTimeCredential, setOneTimeCredential] = useState<IssuedCredential | null>(null);
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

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

  const revealIssuedCredential = async (result: IssuedCredential) => {
    setOneTimeCredential(result);
    setCopied(false);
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
    try {
      await navigator.clipboard.writeText(shortcutAuthorizationValue(result.rawCredential));
      setCopied(true);
      window.open(result.installUrl, '_blank', 'noopener,noreferrer');
    } catch {
      // 클립보드 권한이 없으면 아래의 명시적 복사 버튼으로 계속 진행합니다.
    }
  };

  const issue = async () => {
    setWorking(true);
    setError(null);
    try {
      const result = await shortcutCredentials.issue();
      if (result.kind === 'issued') {
        await revealIssuedCredential(result);
      } else {
        await refresh();
        setError('이미 발급된 키는 다시 볼 수 없습니다. 필요하면 재발급해 주세요.');
      }
    } catch (caught) {
      setError(messageOf(caught));
    } finally {
      setWorking(false);
    }
  };

  const reissue = async () => {
    if (status?.kind !== 'found') return;
    const confirmed = await showConfirm({
      title: '단축어 키 재발급',
      message: '기존 단축어 키는 즉시 사용할 수 없게 됩니다. 새로 발급할까요?',
      confirmLabel: '재발급',
      variant: 'danger',
    });
    if (!confirmed) return;
    setWorking(true);
    setError(null);
    try {
      const result = await shortcutCredentials.reissue(
        status.credential.credentialId,
        status.credential.credentialVersion
      );
      if (result.kind === 'issued') await revealIssuedCredential(result);
      else {
        setOneTimeCredential(null);
        await refresh();
        setError('다른 요청에서 이미 재발급되었습니다. 새 키는 다시 볼 수 없습니다.');
      }
    } catch (caught) {
      setError(messageOf(caught));
    } finally {
      setWorking(false);
    }
  };

  const copyCredential = async () => {
    if (!oneTimeCredential) return;
    try {
      await navigator.clipboard.writeText(
        shortcutAuthorizationValue(oneTimeCredential.rawCredential)
      );
      setCopied(true);
    } catch {
      setError('클립보드에 복사하지 못했습니다. 키를 길게 눌러 직접 복사해 주세요.');
    }
  };

  const active = status?.kind === 'found' && status.credential.status === 'active';

  return (
    <section className="p-4">
      <div className="flex items-center gap-3" data-testid="shortcut-settings-header">
        <KeyRound aria-hidden className="h-5 w-5 shrink-0 text-[#126047]" strokeWidth={1.8} />
        <div className="min-w-0 flex-1">
          <h2 className="break-keep text-[15px] font-semibold text-slate-800">iPhone 결제 자동 등록</h2>
          <p className="mt-0.5 break-keep text-[13px] text-slate-500">
            단축어 키를 한 번 복사한 뒤 설치 화면에서 붙여 넣어 주세요.
          </p>
        </div>
        {!loading && (
          <button
            type="button"
            disabled={working}
            onClick={() => void (active ? reissue() : issue())}
            className="winter-dialog-primary min-h-10 shrink-0 whitespace-nowrap rounded-lg px-3 text-sm font-medium text-white disabled:bg-slate-300"
          >
            {working
              ? active
                ? '재발급 중...'
                : '발급 중...'
              : active
                ? '재발급'
                : '키 발급 및 설치'}
          </button>
        )}
      </div>

      {loading && (
        <p className="mt-3 text-sm text-slate-400">상태를 확인하고 있습니다…</p>
      )}

      {oneTimeCredential && (
        <div className="mt-4 rounded-xl border border-amber-200 bg-amber-50 p-3">
          <p className="text-sm font-medium text-amber-800">이 키는 지금 한 번만 확인할 수 있습니다.</p>
          <code className="mt-2 block break-all rounded-lg bg-white p-2 text-xs text-slate-700">
            {shortcutAuthorizationValue(oneTimeCredential.rawCredential)}
          </code>
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => void copyCredential()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-3 py-2 text-sm font-medium text-white hover:bg-amber-700"
            >
              <Copy className="h-4 w-4" /> {copied ? '복사됨' : '키 복사'}
            </button>
            <a
              href={oneTimeCredential.installUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300 px-3 py-2 text-sm font-medium text-amber-800 hover:bg-amber-100"
            >
              <ExternalLink className="h-4 w-4" /> 설치 화면 열기
            </a>
          </div>
        </div>
      )}

      {error && <p className="mt-3 text-sm text-red-500">{error}</p>}
    </section>
  );
}
