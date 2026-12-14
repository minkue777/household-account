'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Copy, ExternalLink, KeyRound } from 'lucide-react';
import {
  isShortcutProject,
  shortcutAuthorizationValue,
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

function installationValue(result: IssuedCredential, shared: boolean) {
  return shared
    ? shortcutConnectionValue(result.rawCredential, firebaseRuntimeProjectId)
    : shortcutAuthorizationValue(result.rawCredential);
}

// Safari에서는 탭한 시점에 복사를 요청하고, 발급 응답이 오면 값을 채운다.
async function copyIssuedKey(request: Promise<ShortcutCredentialIssueResult>, shared: boolean): Promise<boolean> {
  try {
    if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
      const text = request.then(result => {
        const value = result.kind === 'issued' && installationValue(result, shared);
        if (!value) throw new Error('KEY_NOT_ISSUED');
        return new Blob([value], { type: 'text/plain' });
      });
      // 권한 거절로 브라우저가 값을 읽지 않는 경우에도 거절된 Promise를 방치하지 않는다.
      void text.catch(() => {});
      await navigator.clipboard.write([new ClipboardItem({ 'text/plain': text })]);
    } else {
      const result = await request;
      const value = result.kind === 'issued' && installationValue(result, shared);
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
  const [shared, setShared] = useState(true);
  const invalidProject = shared && !isShortcutProject(firebaseRuntimeProjectId);
  const [showValue, setShowValue] = useState(false);
  const [status, setStatus] = useState<CredentialStatus | null>(null);
  const [oneTimeCredential, setOneTimeCredential] = useState<IssuedCredential | null>(null);
  const [loading, setLoading] = useState(true);
  const [operation, setOperation] = useState<'issue' | 'copy' | null>(null);
  const working = operation !== null;
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [check, setCheck] = useState('');
  const checking = useRef<{ id: string; lastUsedAt?: string } | null>(null);
  const active = status?.kind === 'found' && status.credential.status === 'active'
    ? status.credential : null;
  const value = oneTimeCredential && installationValue(oneTimeCredential, shared);

  function installUrl(result: IssuedCredential) {
    if (shared) return sharedShortcut.installUrl;
    // 개인 서버가 이전 공용 링크를 반환해도 Bearer 키만 받는 문자등록용으로 열지 않습니다.
    const sharedUrls = [sharedShortcut.installUrl, ...sharedShortcut.previousInstallUrls];
    return sharedUrls.includes(result.installUrl.toLowerCase()) ? null : result.installUrl;
  }
  const url = oneTimeCredential && installUrl(oneTimeCredential);

  function chooseShortcut(useShared: boolean) {
    if (oneTimeCredential) setError(null);
    setShared(useShared);
    setCopied(false);
    setShowValue(false);
    checking.current = null;
    setCheck('');
  }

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
          setShowValue(false);
          setOneTimeCredential(null);
        }
        setStatus(next);
      } catch {
        if (!cancelled) setCheck('연결 상태를 확인하지 못했어요. 잠시 후 다시 확인해 주세요.');
      }
    }
    function onReturn() {
      if (document.visibilityState === 'visible') void verify(true);
      else setShowValue(false);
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
    setShowValue(false);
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
      const target = installUrl(result);
      if (target) window.open(target, '_blank', 'noopener,noreferrer');
    }
  };

  const issue = async () => {
    setOperation('issue');
    setError(null);
    try {
      const request = shortcutCredentials.issue();
      const copying = copyIssuedKey(request, shared);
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
      setOperation(null);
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
    setOperation('issue');
    setError(null);
    try {
      const request = shortcutCredentials.reissue(
        status.credential.credentialId,
        status.credential.credentialVersion
      );
      const copying = copyIssuedKey(request, shared);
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
      setOperation(null);
    }
  };

  const copyCredential = async () => {
    if (!value) return;
    setOperation('copy');
    setError(null);
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setShowValue(false);
    } catch {
      setCopied(false);
      setError(shared
        ? '‘직접 보기’를 누르고 연결 정보 전체를 복사해 주세요.'
        : '‘직접 보기’를 누르고 키 전체를 복사해 주세요.');
    } finally {
      setOperation(null);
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
              : shared ? '서버와 개인 키를 한 번에 연결해요.'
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
            disabled={working || invalidProject}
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

      <fieldset disabled={working} className="mt-3 flex gap-4 text-sm text-slate-700">
        <legend className="sr-only">설치할 단축어</legend>
        <label className="flex min-h-10 items-center gap-1.5">
          <input type="radio" name="shortcut-mode" checked={shared} onChange={() => chooseShortcut(true)}
            className="size-4 accent-[#126047]" />
          공용 단축어
        </label>
        <label className="flex min-h-10 items-center gap-1.5">
          <input type="radio" name="shortcut-mode" checked={!shared} onChange={() => chooseShortcut(false)}
            className="size-4 accent-[#126047]" />
          기존 단축어
        </label>
      </fieldset>
      <p className="break-keep text-[13px] leading-relaxed text-slate-600">
        {shared
          ? `iOS 27에서 ‘${sharedShortcut.name}’ 설치 질문에 복사한 연결 정보를 한 번 붙여 넣으세요.`
          : '‘가계부 문자등록’을 쓰고 계시면 기존 키로 계속 사용할 수 있어요.'}
        {active && !oneTimeCredential && ' 재발급하면 이전 키가 즉시 만료돼요.'}
      </p>
      {shared && (
        <p className="mt-1.5 break-keep text-[13px] leading-relaxed text-slate-600">
          선택한 앱의 알림과 ‘원’이 포함된 문자를 내 가계부 서버로 보내요. 결제와 무관한 내용도 포함될 수 있어요. 서버가 해석하지 못한 알림과 문자만 진단용으로 원문을 저장해요.
        </p>
      )}
      {invalidProject && (
        <p role="alert" className="mt-2 text-sm text-red-600">공용 단축어는 실제 Firebase 프로젝트에서만 설치할 수 있어요.</p>
      )}

      {loading && (
        <p className="mt-3 text-sm text-slate-400">상태를 확인하고 있습니다…</p>
      )}

      {oneTimeCredential && !value && (
        <p role="alert" className="mt-3 text-sm text-red-600">연결 정보 형식이 올바르지 않아 복사하지 않았습니다. 가계부 관리자에게 문의하세요.</p>
      )}
      {value && (
        <div className="mt-4 rounded-xl border border-amber-200 bg-amber-50 p-3">
          <p className="break-keep text-sm font-medium text-amber-800">
            {shared ? (copied ? '연결 정보를 복사했어요.' : '연결 정보를 복사해 주세요.')
              : !url ? '기존 단축어에서 키를 직접 바꾸세요. 이 가계부의 설치 링크는 공용 단축어 전용입니다.'
              : copied ? '키를 복사했어요. ‘가계부 문자등록’에 붙여 넣고 추가하세요.'
              : '키 복사 후 설치 화면을 열어 붙여 넣으세요.'}
            {' '}지금만 볼 수 있어요. 다른 사람에게 공유하지 마세요.
          </p>
          {showValue && (
            <code className="mt-2 block select-all break-all rounded-lg bg-white p-2 text-xs text-slate-700">
              {value}
            </code>
          )}
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              disabled={working}
              onClick={() => void copyCredential()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-3 py-2 text-sm font-medium text-white hover:bg-amber-700"
            >
              <Copy className="h-4 w-4" /> {operation === 'copy' ? '복사 중...' : shared ? '연결 정보 복사' : copied ? '복사됨' : '키 복사'}
            </button>
            <button type="button" className="px-2 text-sm font-medium text-amber-800"
              onClick={() => setShowValue(!showValue)} aria-expanded={showValue}>
              {showValue ? '숨기기' : '직접 보기'}
            </button>
            {url && (
              <a
                href={url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300 px-3 py-2 text-sm font-medium text-amber-800 hover:bg-amber-100"
              >
                <ExternalLink className="h-4 w-4" /> 설치 화면 열기
              </a>
            )}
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
        <ShortcutAutomationGuide shared={shared} onCheck={() => {
          checking.current = { id: active.credentialId, lastUsedAt: active.lastUsedAt };
          setCheck('단축어 실행 후 가계부로 돌아오세요.');
        }} />
      )}
      {error && <p className="mt-3 text-sm text-red-500">{error}</p>}
    </section>
  );
}
