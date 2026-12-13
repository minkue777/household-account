'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Copy, ExternalLink, KeyRound } from 'lucide-react';
import {
  shortcutAuthorizationValue,
  shortcutCredentials,
} from '@/features/payment-capture/application/shortcutCredentials';
import type { ShortcutCredentialIssueResult } from '@/platform/functions-api';
import { useAppDialog } from '@/contexts/AppDialogContext';
import ShortcutAutomationGuide from './ShortcutAutomationGuide';

type CredentialStatus = Awaited<ReturnType<typeof shortcutCredentials.status>>;
type IssuedCredential = Extract<ShortcutCredentialIssueResult, { kind: 'issued' }>;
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

// Safari에서는 탭한 시점에 복사를 요청하고, 발급 응답이 오면 값을 채운다.
async function copyIssuedKey(request: Promise<ShortcutCredentialIssueResult>): Promise<boolean> {
  try {
    if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
      const text = request.then(result => {
        if (result.kind !== 'issued') throw new Error('KEY_NOT_ISSUED');
        return new Blob([shortcutAuthorizationValue(result.rawCredential)], { type: 'text/plain' });
      });
      // 권한 거절로 브라우저가 값을 읽지 않는 경우에도 거절된 Promise를 방치하지 않는다.
      void text.catch(() => {});
      await navigator.clipboard.write([new ClipboardItem({ 'text/plain': text })]);
    } else {
      const result = await request;
      if (result.kind !== 'issued') return false;
      await navigator.clipboard.writeText(shortcutAuthorizationValue(result.rawCredential));
    }
    return true;
  } catch {
    return false;
  }
}

export default function ShortcutSettings() {
  const { showConfirm } = useAppDialog();
  const [status, setStatus] = useState<CredentialStatus | null>(null);
  const [oneTimeCredential, setOneTimeCredential] = useState<IssuedCredential | null>(null);
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [check, setCheck] = useState('');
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
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout>;
    async function verify(firstAttempt: boolean) {
      try {
        const next = await shortcutCredentials.status();
        if (cancelled) return;
        const pending = checking.current;
        const current = next.kind === 'found' && next.credential.status === 'active' ? next.credential : null;
        if (pending && current?.credentialId === pending.id &&
            current.lastUsedAt === pending.lastUsedAt && firstAttempt) {
          retry = setTimeout(() => void verify(false), 2400);
          return;
        }
        if (pending) {
          const verified = current?.credentialId === pending.id && current.lastUsedAt &&
            current.lastUsedAt !== pending.lastUsedAt;
          setCheck(verified ? '서버 인증을 확인했어요.' : '새 인증 요청이 없어요. 단축어 이름과 연결 권한을 확인하세요.');
          checking.current = null;
        }
        if (current?.credentialId !== active?.credentialId || current?.lastUsedAt) {
          setOneTimeCredential(null);
        }
        setStatus(next);
      } catch {
        if (!cancelled) setCheck('연결 상태를 확인하지 못했어요. 잠시 후 다시 확인해 주세요.');
      }
    }
    function onReturn() {
      if (document.visibilityState === 'visible') void verify(true);
    }
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      cancelled = true;
      clearTimeout(retry);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [active, working]);

  const revealIssuedCredential = async (result: IssuedCredential, copying: Promise<boolean>) => {
    checking.current = null;
    setCheck('');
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
    if (await copying) {
      setCopied(true);
      window.open(result.installUrl, '_blank', 'noopener,noreferrer');
    }
  };

  const issue = async () => {
    setWorking(true);
    setError(null);
    try {
      const request = shortcutCredentials.issue();
      const copying = copyIssuedKey(request);
      const result = await request;
      if (result.kind === 'issued') {
        await revealIssuedCredential(result, copying);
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
      const request = shortcutCredentials.reissue(
        status.credential.credentialId,
        status.credential.credentialVersion
      );
      const copying = copyIssuedKey(request);
      const result = await request;
      if (result.kind === 'issued') await revealIssuedCredential(result, copying);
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

  return (
    <section className="p-4">
      <div className="flex items-center gap-3" data-testid="shortcut-settings-header">
        <KeyRound aria-hidden className="h-5 w-5 shrink-0 text-[#126047]" strokeWidth={1.8} />
        <div className="min-w-0 flex-1">
          <h2 className="break-keep text-[15px] font-semibold text-slate-800">iPhone 결제 자동 등록</h2>
          <p className="mt-0.5 break-keep text-[13px] text-slate-500">
            {active?.cardNotificationStatus ? cardStatus[active.cardNotificationStatus]
              : active?.lastUsedAt ? '단축어 인증 확인 · 카드 앱 알림 대기'
              : active ? '설치 후 아래에서 연결을 확인해 주세요.'
              : '설치할 때 복사된 키를 한 번 붙여 넣어 주세요.'}
          </p>
          {active?.cardNotificationAt && (
            <p className="mt-1 text-xs text-slate-500">
              마지막 수신 {new Date(active.cardNotificationAt).toLocaleString('ko-KR', {
                timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
              })}
            </p>
          )}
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
          <p className="break-keep text-sm font-medium text-amber-800">
            {copied ? '키를 복사했어요. ‘가계부 문자등록’에 붙여 넣고 추가하세요.'
              : '키 복사 후 설치 화면을 열어 붙여 넣으세요.'} 이 키는 지금만 표시됩니다.
          </p>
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

      {check && <p role="status" className="mt-2 break-keep text-[13px] text-slate-700">{check}</p>}
      {active?.cardNotificationStatus === 'unsupported' && (
        <p className="mt-2 break-keep text-[13px] text-slate-600">
          새 형식이면 개인정보를 가린 알림 화면으로 지원을 요청해 주세요. 기존 단축어는 그대로 두셔도 됩니다. 이번 거래는 지출 내역을 확인한 뒤 직접 입력해 주세요.
        </p>
      )}
      {active && (
        <ShortcutAutomationGuide onCheck={() => {
          checking.current = { id: active.credentialId, lastUsedAt: active.lastUsedAt };
          setCheck('단축어 실행 후 가계부로 돌아오세요.');
        }} />
      )}
      {error && <p className="mt-3 text-sm text-red-500">{error}</p>}
    </section>
  );
}
