'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { ChevronRight, Clock3, Copy, Link2, LoaderCircle } from 'lucide-react';
import type { ClientSessionScope } from '@/composition/clientSessionScope';
import { getRecoverySession, hasRecoveryKey } from '@/platform/privacy/recoverySession';
import { RECOVERY_CHANGE_EVENT, recoveryStatus } from '@/platform/privacy/recoveryMarker';
import { issueDeviceInvitation, joinDeviceInvitation } from '@/platform/privacy/deviceInvitation';

const primary = 'min-h-11 rounded-xl bg-[#096147] px-4 text-sm font-semibold text-white disabled:opacity-50';
const cancel = 'min-h-11 rounded-xl bg-slate-100 px-4 text-sm font-semibold text-slate-700';
const validCode = /^[A-HJ-NP-Z2-9]{8}$/;

type InvitationView = 'pending' | 'join' | 'connecting' | { code: string; expires: number }
  | { memberName: string; email?: string; decide: (allow: boolean) => void };

const connectedNotice = '이 기기가 가계부에 연결되었습니다.';
const checkFailed = '연결을 확인하지 못했습니다. 잠시 후 다시 시도해 주세요.';

function activeSession(scope: ClientSessionScope) {
  try {
    return getRecoverySession(scope.householdId, scope.memberId) === scope;
  } catch { return false; }
}

export function DeviceInvitation({ scope, onDone }: {
  scope: ClientSessionScope;
  onDone: (message: string, failed?: boolean) => void;
}) {
  const [view, setView] = useState<InvitationView>('pending');
  const [copied, setCopied] = useState<boolean>();

  useEffect(() => {
    const request = new AbortController();
    const { signal } = request;
    let timer: number | undefined;
    let connected = false;

    function stop() {
      request.abort();
      window.clearTimeout(timer);
    }

    function current() {
      if (signal.aborted) return false;
      if (activeSession(scope)) return true;
      stop();
      onDone('');
      return false;
    }

    function expire() {
      if (!current()) return;
      stop();
      onDone('초대 코드가 만료되었습니다. 새 코드를 만들어 주세요.', true);
    }

    // 코드 입력 중에 자동 연결이 끝나더라도 새 초대를 발급하지 않습니다.
    async function onChange() {
      try {
        const saved = await hasRecoveryKey(scope);
        if (!current() || saved === connected) return;
        stop();
        if (saved) onDone(connectedNotice);
        else onDone('기기 연결이 해제되었습니다. 다시 연결해 주세요.', true);
      } catch {
        if (!current()) return;
        stop();
        onDone(checkFailed, true);
      }
    }

    async function start() {
      try {
        connected = await hasRecoveryKey(scope);
        if (!current()) return;
        if (!connected && await recoveryStatus(scope) === 'removed' && current()) {
          const { ensureAutomaticRecovery } = await import('@/platform/privacy/automaticRecovery');
          if (!current()) return;
          await ensureAutomaticRecovery(scope, true).catch(() => {});
          if (!current()) return;
          connected = await hasRecoveryKey(scope);
        }
        if (!current()) return;
        window.addEventListener(RECOVERY_CHANGE_EVENT, onChange);
        if (!connected) {
          setView('join');
          return;
        }

        let expires = 0;
        let notice = '새 기기에 연결 승인을 보냈습니다.';
        await issueDeviceInvitation(scope, signal, (code, expiresAt) => {
          if (!current()) return;
          expires = Date.parse(expiresAt);
          if (!validCode.test(code) || !Number.isFinite(expires)) throw new Error();
          if (expires <= Date.now()) return expire();
          setView({ code, expires });
          timer = window.setTimeout(expire, expires - Date.now());
        }, applicant => new Promise<boolean>(resolve => {
          if (!current()) return resolve(false);
          const cancelApproval = () => resolve(false);
          signal.addEventListener('abort', cancelApproval, { once: true });
          if (expires <= Date.now()) return expire();
          setView({
            ...applicant,
            decide(allow) {
              if (!current()) return;
              if (expires <= Date.now()) return expire();
              signal.removeEventListener('abort', cancelApproval);
              notice = allow ? '가입 요청을 승인했습니다.' : '가입 요청을 거절했습니다.';
              setView(allow ? 'connecting' : 'pending');
              resolve(allow);
            },
          });
        }));
        if (current()) onDone(notice);
      } catch (error) {
        if (!current()) return;
        if (error instanceof Error && error.message === 'DEVICE_INVITE_UNAVAILABLE') {
          onDone('이 기기에서는 초대할 수 없습니다. 다른 연결 기기에서 초대해 주세요.', true);
        } else {
          onDone(connected ? '초대하지 못했습니다. 새 코드를 만들어 다시 시도해 주세요.' : checkFailed, true);
        }
      } finally {
        window.clearTimeout(timer);
      }
    }

    window.addEventListener('pagehide', stop);
    void start();
    return () => {
      stop();
      window.removeEventListener('pagehide', stop);
      window.removeEventListener(RECOVERY_CHANGE_EVENT, onChange);
    };
  }, [scope, onDone]);

  if (view === 'join') return <DeviceInvitationForm scope={scope} onConnected={() => onDone(connectedNotice)} />;
  if (view === 'pending') return <p role="status">처리 중…</p>;
  if (view === 'connecting') return <p role="status" className="break-keep">가구원이 연결될 때까지 이 화면을 열어 두세요.</p>;
  if ('decide' in view) return (
    <div className="space-y-3 rounded-xl bg-slate-50 p-3">
      <div role="status">
        <p className="text-[13px] font-medium text-slate-600">가구원 가입 요청</p>
        <p className="mt-1 break-all text-base font-semibold"><bdi>{view.memberName}</bdi></p>
        {view.email && <p className="break-all text-slate-600"><bdi>{view.email}</bdi></p>}
      </div>
      <div className="grid grid-cols-2 gap-2">
        <button type="button" className={cancel} onClick={() => view.decide(false)}>거절</button>
        <button type="button" className={primary} onClick={() => view.decide(true)}>승인</button>
      </div>
    </div>
  );

  const { code, expires } = view;
  async function copy() {
    if (expires <= Date.now() || !activeSession(scope)) return;
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
    } catch { setCopied(false); }
  }

  return (
    <div className="space-y-3">
      <div className="rounded-xl bg-emerald-50 p-3 text-center text-emerald-950">
        <div className="flex items-center justify-center gap-2">
          <code className="select-all text-xl font-bold tracking-widest">{code}</code>
          <button type="button" className="rounded-lg p-3" aria-label="초대 코드 복사" onClick={() => void copy()}>
            <Copy className="h-4 w-4" aria-hidden />
          </button>
        </div>
        <p role="status" className="text-xs">
          {copied && '복사했습니다 · '}{new Date(expires).toLocaleTimeString('ko-KR')}까지 유효
        </p>
        {copied === false && <p role="alert" className="mt-2 text-red-700">코드를 길게 눌러 복사해 주세요.</p>}
      </div>
      <p className="break-keep text-[13px] text-slate-600">초대가 완료될 때까지 이 화면을 열어 두세요.</p>
    </div>
  );
}

export function DeviceInvitationForm({ scope, onConnected }: {
  scope: ClientSessionScope;
  onConnected: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const errorId = useId();
  const pending = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => () => {
    pending.current?.abort();
    pending.current = null;
  }, [scope]);

  function stop() {
    pending.current?.abort();
    pending.current = null;
    setBusy(false);
  }

  async function join() {
    if (pending.current || !input.current || !activeSession(scope)) return;
    const code = input.current.value.trim().toUpperCase();
    if (!validCode.test(code)) {
      setError('초대 코드 8자리를 입력해 주세요.');
      return;
    }
    input.current.value = '';
    const request = new AbortController();
    const current = () => {
      if (!activeSession(scope)) request.abort();
      return !request.signal.aborted;
    };
    pending.current = request;
    setBusy(true);
    setError('');
    try {
      await joinDeviceInvitation(scope, code, request.signal);
      if (current()) onConnected();
    } catch {
      if (current()) setError('연결하지 못했습니다. 초대 기기의 화면이 열려 있는지, 코드가 유효한지 확인해 주세요.');
    } finally {
      if (pending.current === request) {
        pending.current = null;
        setBusy(false);
      }
    }
  }

  return (
    <div className="text-sm text-slate-800">
      <fieldset className="min-w-0" disabled={busy}>
        <div className="mb-2 flex items-center justify-between">
          <label htmlFor={errorId + '-code'} className="text-[15px] font-semibold">초대 코드</label>
          <span className="flex items-center gap-1 text-[13px] text-slate-500"><Clock3 size={14} aria-hidden />5분간 유효</span>
        </div>
        <input id={errorId + '-code'} ref={input} type="text" autoComplete="off" autoCapitalize="characters" autoCorrect="off"
            aria-invalid={!!error} aria-describedby={error ? errorId : undefined}
            spellCheck={false} placeholder="영문과 숫자 8자리" enterKeyHint="done"
            onChange={() => setError('')}
            onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); join(); } }}
            className="block h-14 w-full rounded-xl border border-slate-300 px-3 text-center text-xl font-bold uppercase tracking-[0.2em] text-[#193650] placeholder:text-base placeholder:font-normal placeholder:tracking-normal placeholder:text-slate-500 focus:border-emerald-700 focus:outline-none focus:ring-2 focus:ring-emerald-100 aria-[invalid=true]:border-rose-600" />
        {error && <p id={errorId} role="alert" className="mt-2 break-keep text-rose-700">{error}</p>}
        <button type="button" className="winter-dialog-primary mt-4 flex min-h-12 w-full items-center justify-center gap-2 rounded-xl text-base font-semibold text-white disabled:bg-emerald-800/70" onClick={join}>
          {busy ? <LoaderCircle aria-hidden size={18} className="motion-safe:animate-spin" /> : <Link2 aria-hidden size={19} />}
          {busy ? '연결 중…' : '연결하기'}
        </button>
      </fieldset>
      {busy && <button type="button" className={cancel + ' mt-2 w-full'} onClick={stop}>취소</button>}
      <div className="mt-5 rounded-xl bg-[#f1f6fb] px-2 py-3 text-center">
        <p className="break-keep text-[13px] text-slate-600">이미 연결된 기기에서 코드를 만들어 주세요.</p>
        <p className="mt-1 flex items-center justify-center gap-1 font-semibold text-[#234666]">
          설정 <ChevronRight aria-hidden size={14} /> 가구원 초대 <ChevronRight aria-hidden size={14} /> 코드 생성
        </p>
      </div>
    </div>
  );
}
