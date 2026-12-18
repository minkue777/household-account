'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { FileUp, Smartphone } from 'lucide-react';
import { useAppDialog } from '@/contexts/AppDialogContext';
import type { ClientSessionScope } from '@/composition/clientSessionScope';
import {
  forgetRecovery, getRecoverySession, hasRecoveryKey, prepareRecoveryInbox, probeRecoveryInbox, registerRecovery,
} from '@/platform/privacy/recoverySession';
import { RECOVERY_CHANGE_EVENT } from '@/platform/privacy/recoveryMarker';
import { DeviceInvitationForm, InviteDevice } from './DeviceInvitation';
import SettingsSectionButton from './SettingsSectionButton';
import { useSettingsSectionExpansion } from './useSettingsSectionExpansion';

const errors = {
  status: '이 기기의 연결 상태를 확인하지 못했습니다. 설정을 다시 열어 주세요.',
  connect: '가계부에 연결하지 못했습니다. 잠시 후 다시 시도해 주세요.',
  file: '복구 파일을 읽지 못했습니다. 선택한 파일을 확인해 주세요.',
  register: '가계부에 연결하지 못했습니다. 복구 파일과 코드를 확인해 주세요.',
  verify: '이 기기의 연결을 확인하지 못했습니다. 잠시 후 다시 시도해 주세요.',
  remove: '이 기기의 연결을 해제하지 못했습니다.',
};
type Step = keyof typeof errors;
type Props = { householdId: string; memberId: string };

function sessionFor({ householdId, memberId }: Props) {
  try {
    return getRecoverySession(householdId, memberId);
  } catch {
    return undefined;
  }
}

export default function HouseholdRecoverySettings(props: Props) {
  const [expanded, setExpanded] = useSettingsSectionExpansion();
  const scope = expanded && sessionFor(props);
  return (
    <div>
      <SettingsSectionButton icon={Smartphone} title="이 기기 관리" summary="가계부 연결"
        expanded={expanded} onClick={() => setExpanded(!expanded)} />
      {expanded && (scope
        ? <RecoveryPanel key={scope.sessionGeneration} scope={scope} />
        : <p role="alert" className="p-4 text-sm text-red-700">로그인을 확인한 뒤 설정을 다시 열어 주세요.</p>)}
    </div>
  );
}

const passwordInput = {
  type: 'password', autoComplete: 'off', autoCapitalize: 'none', autoCorrect: 'off', spellCheck: false,
  className: 'mt-1.5 block min-h-11 w-full rounded-xl border border-slate-200 px-3 text-base font-normal focus:border-emerald-700',
};
const primary = 'min-h-11 rounded-xl bg-[#096147] px-4 text-sm font-semibold text-white disabled:opacity-50';

function RecoveryPanel({ scope }: { scope: ClientSessionScope }) {
  const { showConfirm } = useAppDialog();
  const envelope = useRef<HTMLInputElement>(null);
  const code = useRef<HTMLInputElement>(null);
  const operation = useRef<{ step: Step } | null>(null);
  const [busy, setBusy] = useState<Step | null>(null);
  const [registered, setRegistered] = useState<boolean>();
  const [manual, setManual] = useState(false);
  const [inviting, setInviting] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const run = useCallback(async (step: Step, action: (current: () => boolean) => Promise<void>) => {
    if (operation.current || sessionFor(scope) !== scope) return;
    const token = { step };
    operation.current = token;
    const current = () => operation.current === token && sessionFor(scope) === scope;
    setBusy(step);
    setError('');
    setNotice('');
    try {
      await action(current);
    } catch (error) {
      if ((step === 'register' || step === 'connect') && current()) {
        // 저장 후 서버에서 확인하는 단계만 실패했을 수도 있습니다.
        const saved = await hasRecoveryKey(scope).catch(() => undefined);
        if (current()) {
          setRegistered(saved);
          setError(saved === undefined ? errors.status : saved ? errors.verify : errors[step]);
        }
      } else if (current()) {
        setError(step === 'verify' && error instanceof Error && error.message === 'DEVICE_INBOX_UNSUPPORTED'
          ? '이 브라우저는 결제 알림 확인을 지원하지 않습니다.' : errors[step]);
      }
    } finally {
      if (operation.current === token) {
        operation.current = null;
        setBusy(null);
      }
    }
  }, [scope]);

  useEffect(() => {
    function refresh() {
      // 첫 조회 도중 자동 연결이 끝나면 최신 상태만 반영합니다.
      if (operation.current?.step === 'status') operation.current = null;
      void run('status', async current => {
        const saved = await hasRecoveryKey(scope);
        if (current()) {
          setRegistered(saved);
          if (saved) setManual(false);
          else setInviting(false);
        }
      });
    }
    window.addEventListener(RECOVERY_CHANGE_EVENT, refresh);
    refresh();
    return () => {
      window.removeEventListener(RECOVERY_CHANGE_EVENT, refresh);
      operation.current = null;
    };
  }, [run, scope]);

  function connect() {
    void run('connect', async current => {
      const { ensureAutomaticRecovery } = await import('@/platform/privacy/automaticRecovery');
      if (!current()) return;
      await ensureAutomaticRecovery(scope, true);
      if (!current()) return;
      const saved = await hasRecoveryKey(scope);
      if (!current()) return;
      if (saved) setRegistered(true);
      else setError(errors.connect);
    });
  }

  function verify() {
    void run('verify', async current => {
      // 준비 과정에서 가계부 읽기도 함께 검증합니다.
      await prepareRecoveryInbox(scope, current);
      if (!current()) return;
      await probeRecoveryInbox(scope, current);
      if (current()) setNotice('가계부와 결제 알림 연결을 확인했습니다. 알림 설정은 그대로입니다.');
    });
  }

  function readFile(input: HTMLInputElement) {
    const file = input.files?.[0];
    input.value = '';
    if (!file || !envelope.current) return;
    envelope.current.value = '';
    void run('file', async current => {
      if (file.size !== 84 || !/\.gk1$/i.test(file.name)) throw new Error();
      const text = await file.text();
      if (!/^gk1\.[A-Za-z0-9_-]{80}$/.test(text)) throw new Error();
      if (current() && envelope.current) {
        envelope.current.value = text;
        setNotice('복구 파일을 읽었습니다.');
      }
    });
  }

  function register() {
    if (!envelope.current || !code.current) return;
    // React 상태와 브라우저 제출 기록에 비밀값을 남기지 않습니다.
    const value = envelope.current.value.trim();
    const secret = code.current.value.trim();
    envelope.current.value = '';
    code.current.value = '';
    void run('register', async current => {
      if (!/^gk1\.[A-Za-z0-9_-]{80}$/.test(value) || !/^[A-Za-z0-9_-]{43}$/.test(secret)) {
        setError('84자 복구 정보와 43자 복구 코드를 모두 입력해 주세요.');
        return;
      }
      await registerRecovery(scope, value, secret, current);
      if (current()) {
        setRegistered(true);
        setManual(false);
      }
    });
  }

  function remove() {
    void run('remove', async current => {
      const confirmed = await showConfirm({
        title: '이 기기 연결 해제',
        message: '이 기기에서만 가계부 연결 정보를 삭제합니다. 다시 로그인해도 자동으로 연결되지 않습니다. 다시 연결할 때 다른 가구원의 초대 코드가 필요할 수 있습니다.',
        confirmLabel: '연결 해제', variant: 'danger',
      });
      if (!confirmed || !current()) return;
      await forgetRecovery(scope);
      if (current()) {
        setRegistered(false);
        setManual(false);
        setNotice('이 기기의 연결을 해제했습니다.');
      }
    });
  }

  return (
    <div className="space-y-3 p-4 text-sm text-slate-800">
      {busy === 'status' && <p role="status">연결 상태 확인 중…</p>}
      {registered === false && !manual && (
        <DeviceInvitationForm scope={scope} disabled={!!busy}
          onConnected={() => { setRegistered(true); setNotice(''); setError(''); }}>
          <div className="flex items-center justify-between gap-2">
            <button type="button" className="min-h-11 font-medium text-emerald-800" onClick={connect}>
              {busy === 'connect' ? '연결 중…' : '자동 연결 재시도'}
            </button>
            <button type="button" className="min-h-11 font-medium text-slate-600"
              onClick={() => { setError(''); setNotice(''); setManual(true); }}>복구 파일로 연결</button>
          </div>
        </DeviceInvitationForm>
      )}
      {registered === false && manual && (
        <fieldset disabled={!!busy} className="min-w-0 space-y-3">
          <div className="flex items-end gap-2">
            <label className="min-w-0 flex-1 font-medium">
              복구 정보
              <input {...passwordInput} ref={envelope} placeholder="84자 붙여넣기" />
            </label>
            <label className="flex min-h-11 shrink-0 cursor-pointer items-center gap-1.5 rounded-xl bg-emerald-50 px-3 font-semibold text-[#126047] focus-within:ring-2 focus-within:ring-emerald-700">
              <FileUp size={16} aria-hidden />파일 선택
              <input type="file" className="sr-only" onChange={event => readFile(event.currentTarget)} />
            </label>
          </div>
          <label className="block font-medium">
            복구 코드
            <input {...passwordInput} ref={code} placeholder="43자 입력" />
          </label>
          <div className="grid grid-cols-2 gap-2">
            <button type="button" className="min-h-11 rounded-xl bg-slate-100 font-semibold text-slate-700"
              onClick={() => { setManual(false); setError(''); setNotice(''); }}>취소</button>
            <button type="button" className={primary} onClick={register}>
              {busy === 'register' ? '연결 중…' : '연결하기'}
            </button>
          </div>
        </fieldset>
      )}
      {registered && inviting && (
        <InviteDevice scope={scope} onClose={() => setInviting(false)} onSent={() => {
          setInviting(false);
          setNotice('새 기기에 연결 승인을 보냈습니다.');
        }} />
      )}
      {registered && !inviting && (
        <div className="space-y-3">
          {!notice && <p>이 기기가 가계부에 연결되어 있습니다.</p>}
          <button type="button" disabled={!!busy} className={primary + ' w-full'}
            onClick={() => { setError(''); setNotice(''); setInviting(true); }}>새 기기 초대</button>
          <div className="grid grid-cols-2 gap-2">
            <button type="button" disabled={!!busy} className="min-h-11 rounded-xl bg-emerald-50 font-semibold text-emerald-800 disabled:opacity-50" onClick={verify}>
              {busy === 'verify' ? '확인 중…' : '연결 확인'}
            </button>
            <button type="button" disabled={!!busy} onClick={remove}
              className="min-h-11 rounded-xl bg-rose-50 font-semibold text-rose-800 disabled:opacity-50">연결 해제</button>
          </div>
        </div>
      )}
      {notice && <p role="status" className="text-emerald-800">{notice}</p>}
      {error && <p role="alert" className="break-keep text-red-700">{error}</p>}
    </div>
  );
}
