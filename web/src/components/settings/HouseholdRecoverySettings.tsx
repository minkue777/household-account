'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { FileUp, ShieldCheck } from 'lucide-react';
import { useAppDialog } from '@/contexts/AppDialogContext';
import type { ClientSessionScope } from '@/composition/clientSessionScope';
import {
  forgetRecovery, getRecoverySession, hasRecoveryKey, prepareRecoveryInbox, probeRecoveryInbox, registerRecovery, verifyRecovery,
} from '@/platform/privacy/recoverySession';
import SettingsSectionButton from './SettingsSectionButton';
import { useSettingsSectionExpansion } from './useSettingsSectionExpansion';

const errors = {
  status: '이 기기의 저장 상태를 확인하지 못했습니다. 설정을 다시 열어 주세요.',
  file: '복구 파일을 읽지 못했습니다. device.gk1 파일을 선택해 주세요.',
  register: '등록하지 못했습니다. 복구 파일과 코드를 확인한 뒤 다시 시도해 주세요.',
  verify: '저장된 키로 카테고리를 확인하지 못했습니다. 잠시 후 다시 시도해 주세요.',
  probe: '알림 암호화를 확인하지 못했습니다. 복구 키를 다시 확인한 뒤 시도해 주세요.',
  prepare: '이 기기의 전환 준비를 확인하지 못했습니다. 복구 키를 확인한 뒤 다시 시도해 주세요.',
  remove: '이 기기에서 복구 키를 삭제하지 못했습니다.',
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
      <SettingsSectionButton icon={ShieldCheck} title="기기 복구 키" summary="등록 및 확인"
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
  const operation = useRef<object | null>(null);
  const [busy, setBusy] = useState<Step | null>(null);
  const [registered, setRegistered] = useState<boolean>();
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const run = useCallback(async (step: Step, action: (current: () => boolean) => Promise<void>) => {
    if (operation.current || sessionFor(scope) !== scope) return;
    const token = {};
    operation.current = token;
    const current = () => operation.current === token && sessionFor(scope) === scope;
    setBusy(step);
    setError('');
    setNotice('');
    try {
      await action(current);
    } catch (error) {
      if (step === 'register' && current()) {
        // 저장 후 서버에서 확인하는 단계만 실패했을 수도 있습니다.
        const saved = await hasRecoveryKey(scope).catch(() => undefined);
        if (current()) {
          setRegistered(saved);
          setError(saved === undefined ? errors.status : saved ? errors.verify : errors.register);
        }
      } else if (current()) {
        setError((step === 'probe' || step === 'prepare') && error instanceof Error && error.message === 'DEVICE_INBOX_UNSUPPORTED'
          ? '이 브라우저는 새 알림 암호화 방식을 지원하지 않습니다.' : errors[step]);
      }
    } finally {
      if (operation.current === token) {
        operation.current = null;
        setBusy(null);
      }
    }
  }, [scope]);

  useEffect(() => {
    void run('status', async current => {
      const saved = await hasRecoveryKey(scope);
      if (current()) setRegistered(saved);
    });
    return () => { operation.current = null; };
  }, [run, scope]);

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
        setNotice('이 기기에 복구 키를 등록했습니다.');
      }
    });
  }

  function remove() {
    void run('remove', async current => {
      const confirmed = await showConfirm({
        title: '기기 복구 키 삭제',
        message: '이 기기에서만 복구 키를 삭제합니다. 다시 등록하려면 복구 파일과 코드가 필요합니다.',
        confirmLabel: '삭제', variant: 'danger',
      });
      if (!confirmed || !current()) return;
      await forgetRecovery(scope);
      if (current()) {
        setRegistered(false);
        setNotice('이 기기에서 복구 키를 삭제했습니다.');
      }
    });
  }

  return (
    <div className="space-y-3 p-4 text-sm text-slate-800">
      <p className="break-keep leading-5 text-slate-600">서버 키는 아직 유지됩니다. 로그아웃해도 키가 남으므로 개인 기기에서만 등록하세요. 복구 파일과 코드는 따로 보관하세요.</p>
      {busy === 'status' && <p role="status">등록 상태 확인 중…</p>}
      {registered === false && (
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
          <button type="button" className={primary + ' w-full'} onClick={register}>
            {busy === 'register' ? '등록 중…' : '이 기기에 등록'}
          </button>
        </fieldset>
      )}
      {registered && (
        <div className="space-y-3">
          {!notice && <p>이 기기에 복구 키가 등록되어 있습니다.</p>}
          <div className="grid grid-cols-2 gap-2">
            <button type="button" disabled={!!busy} className={primary} onClick={() => void run('verify', async current => {
              await verifyRecovery(scope);
              if (current()) setNotice('저장된 키로 현재 카테고리를 열어 확인했습니다.');
            })}>{busy === 'verify' ? '확인 중…' : '다시 확인'}</button>
            <button type="button" disabled={!!busy} onClick={remove}
              className="min-h-11 rounded-xl bg-rose-50 font-semibold text-rose-800 disabled:opacity-50">기기에서 삭제</button>
          </div>
          <div className="space-y-2 border-t border-slate-100 pt-3">
            <p className="break-keep text-[13px] text-slate-600">실제 알림을 보내거나 설정을 바꾸지 않고 테스트 문구로 확인합니다.</p>
            <button type="button" disabled={!!busy} onClick={() => void run('probe', async current => {
              await probeRecoveryInbox(scope, current);
              if (current()) setNotice('이 기기에서 암호화된 테스트 문구를 열었습니다. 알림 설정은 그대로입니다.');
            })} className="min-h-11 w-full rounded-xl border border-emerald-700/30 font-semibold text-[#126047] disabled:opacity-50">
              {busy === 'probe' ? '알림 암호화 확인 중…' : '알림 암호화 확인'}
            </button>
          </div>
          <div className="space-y-2 border-t border-slate-100 pt-3">
            <p className="break-keep text-[13px] text-slate-600">저장된 키로 결제를 처리할 수 있는지 확인합니다. 확인 기록은 7일간 유효하며 자동으로 전환되지 않습니다.</p>
            <button type="button" disabled={!!busy} onClick={() => void run('prepare', async current => {
              await prepareRecoveryInbox(scope, current);
              if (current()) setNotice('이 기기의 전환 준비를 확인했습니다. 현재 처리 방식은 그대로입니다.');
            })} className={primary + ' w-full'}>
              {busy === 'prepare' ? '기기 확인 중…' : '이 기기 전환 준비'}
            </button>
          </div>
        </div>
      )}
      {notice && <p role="status" className="text-emerald-800">{notice}</p>}
      {error && <p role="alert" className="break-keep text-red-700">{error}</p>}
    </div>
  );
}
