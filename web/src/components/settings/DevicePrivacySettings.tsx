'use client';

import { useState } from 'react';
import { LockKeyhole, ChevronDown, Copy } from 'lucide-react';
import { requireClientSessionScope } from '@/composition/clientSessionScope';
import { checkDeviceSession, deviceRequest } from '@/platform/functions-api/devicePrivacy';
import { createDeviceKey, type DeviceBackup } from '@/platform/privacy/deviceKeys';
import { activeDeviceKey, connectDevice, visitDevice } from '@/platform/privacy/deviceSession';

type Stage = { kind: 'closed' | 'ready' | 'new' } | { kind: 'generate'; backup: DeviceBackup; code: string }
  | { kind: 'confirm' | 'recover'; backup: DeviceBackup } | { kind: 'connected'; date?: string };

const primary = 'mt-3 w-full rounded-xl bg-[#116452] py-3 text-sm font-semibold text-white disabled:opacity-50';

export default function DevicePrivacySettings({ householdId, memberId }: { householdId: string; memberId: string }) {
  const [stage, setStage] = useState<Stage>({ kind: 'closed' });
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [copied, setCopied] = useState(false);
  const open = stage.kind !== 'closed';

  async function run(action: 'check' | 'create' | 'connect') {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try {
      const scope = requireClientSessionScope();
      checkDeviceSession(scope);
      if (scope.householdId !== householdId || scope.memberId !== memberId) throw new Error('DEVICE_SESSION_CHANGED');
      if (action === 'create') {
        const { code, backup } = await createDeviceKey(householdId);
        checkDeviceSession(scope);
        setCopied(false);
        setStage({ kind: 'generate', code, backup });
        return;
      }
      if (action === 'connect' && (stage.kind === 'confirm' || stage.kind === 'recover')) {
        await connectDevice(scope, stage.backup, input, stage.kind === 'confirm');
        setInput('');
        setStage({ kind: 'ready' });
      }
      const { backup } = await deviceRequest(scope, { action: 'status' });
      if (!backup) {
        setStage({ kind: 'new' });
        return;
      }
      const latest = await visitDevice(scope);
      checkDeviceSession(scope);
      setStage(activeDeviceKey(scope)?.keyId === backup.keyId
        ? { kind: 'connected', date: latest?.localDate } : { kind: 'recover', backup });
    } catch (error) {
      const conflict = (error as { code?: string })?.code === 'functions/already-exists';
      if (conflict) { setStage({ kind: 'ready' }); setInput(''); }
      setMessage(conflict ? '다른 기기에서 먼저 등록했습니다. 등록한 기기의 복구 코드를 사용해 주세요.'
        : error instanceof Error && error.message === 'DEVICE_RECOVERY_FAILED' ? '복구 코드를 다시 확인해 주세요.'
        : '연결 상태를 확인하지 못했습니다. 잠시 후 다시 시도해 주세요.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="rounded-2xl bg-white px-4 shadow-sm">
      <button type="button" aria-expanded={open} disabled={busy} className="flex min-h-16 w-full items-center gap-3 text-left"
        onClick={() => {
          setMessage(''); setInput('');
          setStage({ kind: open ? 'closed' : 'ready' });
          if (!open) void run('check');
        }}>
        <LockKeyhole aria-hidden size={21} className="text-[#116452]" />
        <span className="flex-1 font-semibold text-slate-800">기기 키 관리</span>
        <ChevronDown aria-hidden size={19} className={open ? 'rotate-180' : ''} />
      </button>
      {open && <div className="border-t border-slate-100 py-4 text-sm leading-6 text-slate-700">
        <p>이 기기에서 지출·자산의 실시간 내역과 일별 자산 마감을 복호화합니다. 시험 기간에는 기존 서버 암호화와 자동 처리를 유지합니다.</p>
        {stage.kind === 'new' && <>
          <p className="mt-3">가족이 함께 쓸 키를 이 기기에서 만듭니다. 다른 기기는 복구 코드로 연결할 수 있습니다.</p>
          <button type="button" className={primary} disabled={busy} onClick={() => void run('create')}>기기 키 만들기</button>
        </>}
        {stage.kind === 'generate' && <>
          <p className="mt-3 font-semibold">복구 코드를 안전한 곳에 보관해 주세요.</p>
          <p>가족 외에는 공유하지 마세요. 모든 기기와 코드를 잃으면 기기 키를 복원할 수 없습니다.</p>
          <code className="mt-3 block select-all break-all rounded-lg bg-slate-100 p-3">{stage.code}</code>
          <button type="button" className="inline-flex min-h-11 items-center gap-1 font-semibold text-[#116452]"
            onClick={() => navigator.clipboard?.writeText(stage.code).then(() => setCopied(true),
              () => setMessage('코드를 길게 눌러 복사해 주세요.'))}>
            <Copy size={15} aria-hidden />{copied ? '복사했어요' : '코드 복사'}
          </button>
          <button type="button" className={primary} onClick={() => {
            setStage({ kind: 'confirm', backup: stage.backup }); setMessage('');
          }}>보관한 코드 확인하기</button>
        </>}
        {(stage.kind === 'confirm' || stage.kind === 'recover') && <>
          <label className="mt-3 block font-semibold">
            {stage.kind === 'confirm' ? '보관한 복구 코드를 다시 입력해 주세요.' : '가족의 복구 코드를 입력해 주세요.'}
            <input type="password" autoComplete="off" autoCapitalize="none" spellCheck={false}
              className="mt-2 block w-full rounded-lg border border-slate-300 p-3 font-mono" value={input}
              onChange={event => setInput(event.target.value)} />
          </label>
          <button type="button" className={primary} disabled={busy || !input.trim()} onClick={() => void run('connect')}>
            {stage.kind === 'confirm' ? '키 등록하기' : '이 기기 연결하기'}
          </button>
        </>}
        {stage.kind === 'connected' && <>
          <p className="mt-3 font-bold text-[#116452]">이 기기가 연결되었습니다.</p>
          <p>{stage.date ? stage.date + '까지 자산 마감 확인' : '등록 후 첫 자산 마감을 기다리고 있습니다.'}</p>
        </>}
        {busy && <p role="status" className="mt-3">처리 중입니다…</p>}
        {message && <p role="alert" className="mt-3 text-red-700">{message}</p>}
        {!busy && (stage.kind === 'ready' || stage.kind === 'connected') &&
          <button type="button" className="mt-2 min-h-11 font-semibold text-[#116452]" onClick={() => void run('check')}>다시 확인</button>}
      </div>}
    </section>
  );
}
