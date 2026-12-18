'use client';

import { useEffect, useRef, useState } from 'react';
import { Copy } from 'lucide-react';
import type { ClientSessionScope } from '@/composition/clientSessionScope';
import { getRecoverySession, hasRecoveryKey } from '@/platform/privacy/recoverySession';
import { RECOVERY_CHANGE_EVENT, recoveryStatus } from '@/platform/privacy/recoveryMarker';
import { issueDeviceInvitation, joinDeviceInvitation } from '@/platform/privacy/deviceInvitation';

const primary = 'min-h-11 rounded-xl bg-[#096147] px-4 text-sm font-semibold text-white disabled:opacity-50';
const cancel = 'min-h-11 rounded-xl bg-slate-100 px-4 text-sm font-semibold text-slate-700';
const validCode = /^[A-HJ-NP-Z2-9]{8}$/;

export function ExistingMemberInvitation({ scope, onClose, onDone }: {
  scope: ClientSessionScope;
  onClose: () => void;
  onDone: (notice: string) => void;
}) {
  const [mode, setMode] = useState<'issue' | 'join' | 'failed'>();
  useEffect(() => {
    let generation = 0;
    async function refresh(reconnect = false) {
      const attempt = ++generation;
      const current = () => attempt === generation && getRecoverySession(scope.householdId, scope.memberId) === scope;
      try {
        let connected = await hasRecoveryKey(scope);
        // 사용자가 직접 기존 가구원 연결을 연 경우에만 과거에 해제한 기기의 연결을 다시 시도합니다.
        if (!connected && reconnect && await recoveryStatus(scope) === 'removed' && current()) {
          const { ensureAutomaticRecovery } = await import('@/platform/privacy/automaticRecovery');
          if (!current()) return;
          await ensureAutomaticRecovery(scope, true).catch(() => {});
          if (!current()) return;
          connected = await hasRecoveryKey(scope);
        }
        if (current()) setMode(connected ? 'issue' : 'join');
      } catch {
        if (attempt === generation) setMode('failed');
      }
    }
    const onChange = () => void refresh();
    window.addEventListener(RECOVERY_CHANGE_EVENT, onChange);
    void refresh(true);
    return () => {
      generation++;
      window.removeEventListener(RECOVERY_CHANGE_EVENT, onChange);
    };
  }, [scope]);

  if (mode === 'failed') return <p role="alert">연결을 확인하지 못했습니다. 잠시 후 다시 시도해 주세요.</p>;
  if (!mode) return <p role="status">확인 중…</p>;
  if (mode === 'issue') return <InviteDevice scope={scope} onClose={onClose}
    onSent={() => onDone('새 기기에 연결 승인을 보냈습니다.')} />;
  return <DeviceInvitationForm scope={scope} onConnected={() => onDone('이 기기가 가계부에 연결되었습니다.')} />;
}

// 화면이나 계정이 바뀌면 진행 중인 요청을 중지하고 이전 응답을 무시합니다.
function useInvitationRequest(scope: ClientSessionScope) {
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

  async function run(action: (signal: AbortSignal, current: () => boolean) => Promise<void>, failure: string) {
    if (pending.current) return;
    const request = new AbortController();
    const current = () => {
      if (request.signal.aborted) return false;
      try {
        if (getRecoverySession(scope.householdId, scope.memberId) === scope) return true;
      } catch { /* 로그아웃 또는 계정 변경 */ }
      request.abort();
      return false;
    };
    if (!current()) return;
    pending.current = request;
    setBusy(true);
    setError('');
    try {
      await action(request.signal, current);
    } catch (error) {
      if (current()) setError(error instanceof Error && error.message === 'DEVICE_INVITE_UNAVAILABLE'
        ? '이 기기에서는 초대할 수 없습니다. 다른 연결 기기에서 초대해 주세요.' : failure);
    } finally {
      if (pending.current === request) {
        pending.current = null;
        setBusy(false);
      }
    }
  }

  return { busy, run, stop, error, setError };
}

export function DeviceInvitationForm({ scope, onConnected }: {
  scope: ClientSessionScope;
  onConnected: () => void;
}) {
  const { busy, run, stop, error, setError } = useInvitationRequest(scope);
  const input = useRef<HTMLInputElement>(null);

  function join() {
    if (busy || !input.current) return;
    const code = input.current.value.trim().toUpperCase();
    if (!validCode.test(code)) {
      setError('초대 코드 8자리를 입력해 주세요.');
      return;
    }
    input.current.value = '';
    void run(async (signal, current) => {
      await joinDeviceInvitation(scope, code, signal);
      if (current()) onConnected();
    }, '연결하지 못했습니다. 초대 기기의 화면이 열려 있는지, 코드가 유효한지 확인해 주세요.');
  }

  return (
    <div className="space-y-2 text-sm text-slate-800">
      <fieldset className="min-w-0 space-y-2" disabled={busy}>
        <label className="block font-medium">
          초대 코드
          <input ref={input} type="text" autoComplete="off" autoCapitalize="characters" autoCorrect="off"
            spellCheck={false} placeholder="영문과 숫자 8자리" enterKeyHint="done"
            onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); join(); } }}
            className="mt-1.5 block min-h-11 w-full rounded-xl border border-slate-200 px-3 text-center text-base font-semibold uppercase tracking-widest placeholder:font-normal placeholder:tracking-normal" />
        </label>
        <p className="break-keep text-[13px] text-slate-600">다른 가구원의 기기에서 설정 → 가구원 초대 → 코드 생성 → 기존 가구원 연결을 눌러 주세요.</p>
        <button type="button" className={primary + ' w-full'} onClick={join}>
          {busy ? '연결 중…' : '연결하기'}
        </button>
      </fieldset>
      {busy && <button type="button" className={cancel + ' w-full'} onClick={stop}>취소</button>}
      {error && <p role="alert" className="break-keep text-red-700">{error}</p>}
    </div>
  );
}

function InviteDevice({ scope, onClose, onSent }: {
  scope: ClientSessionScope;
  onClose: () => void;
  onSent: () => void;
}) {
  const { busy, run, stop, error, setError } = useInvitationRequest(scope);
  const [invitation, setInvitation] = useState<{ code: string; expires: number }>();
  const [copied, setCopied] = useState<boolean>();

  function issue() {
    setCopied(undefined);
    void run(async (signal, current) => {
      let timer: number | undefined;
      const clearTimer = () => window.clearTimeout(timer);
      signal.addEventListener('abort', clearTimer, { once: true });
      try {
        await issueDeviceInvitation(scope, signal, (code, expiresAt) => {
          if (!current()) return;
          const expires = Date.parse(expiresAt);
          if (!validCode.test(code) || !Number.isFinite(expires)) throw new Error();
          setInvitation({ code, expires });
          timer = window.setTimeout(() => {
            if (!current()) return;
            stop();
            setInvitation(undefined);
            setError('초대 코드가 만료되었습니다. 새 코드를 만들어 주세요.');
          }, Math.max(0, expires - Date.now()));
        });
        if (current()) onSent();
      } finally {
        signal.removeEventListener('abort', clearTimer);
        clearTimer();
        if (current()) setInvitation(undefined);
      }
    }, '초대하지 못했습니다. 새 코드를 만들어 다시 시도해 주세요.');
  }

  async function copy() {
    if (!invitation || invitation.expires <= Date.now()) return;
    try {
      await navigator.clipboard.writeText(invitation.code);
      setCopied(true);
    } catch { setCopied(false); }
  }

  return (
    <div className="space-y-3">
      <p className="font-semibold">기존 가구원 연결</p>
      {invitation ? (
        <>
          <div className="rounded-xl bg-emerald-50 p-3 text-center text-emerald-950">
            <div className="flex items-center justify-center gap-2">
              <code className="select-all text-xl font-bold tracking-widest">{invitation.code}</code>
              <button type="button" className="rounded-lg p-3" aria-label="초대 코드 복사" onClick={() => void copy()}>
                <Copy className="h-4 w-4" aria-hidden />
              </button>
            </div>
            <p role="status" className="text-xs">
              {copied && '복사했습니다 · '}{new Date(invitation.expires).toLocaleTimeString('ko-KR')}까지 유효
            </p>
            {copied === false && <p role="alert" className="mt-2 text-red-700">코드를 길게 눌러 복사해 주세요.</p>}
          </div>
          <p className="break-keep">새 기기가 연결될 때까지 이 화면을 열어 두세요.</p>
        </>
      ) : <p className="break-keep text-slate-600">코드는 5분간 유효합니다. 함께 쓰는 가구원에게만 전달해 주세요.</p>}
      {error && <p role="alert" className="break-keep text-red-700">{error}</p>}
      <div className="flex gap-2">
        <button type="button" className={cancel + ' flex-1'} onClick={() => { stop(); onClose(); }}>취소</button>
        {!invitation && <button type="button" className={primary + ' flex-auto'} disabled={busy} onClick={issue}>
          {busy ? '생성 중…' : '초대 코드 생성'}
        </button>}
      </div>
    </div>
  );
}
