'use client';

import { useState } from 'react';
import { UserRound, X } from 'lucide-react';

import ModalOverlay from '@/components/common/ModalOverlay';
import { useAppDialog } from '@/contexts/AppDialogContext';
import type { AssetOwnerProfileWireView } from '@/platform/functions-api';

export default function AssetOwnerProfileModal({
  isOpen,
  profiles,
  onClose,
  onCreate,
  onRename,
}: {
  isOpen: boolean;
  profiles: AssetOwnerProfileWireView[];
  onClose(): void;
  onCreate(displayName: string): Promise<void>;
  onRename(profile: AssetOwnerProfileWireView, displayName: string): Promise<void>;
}) {
  const { showPrompt } = useAppDialog();
  const [displayName, setDisplayName] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!isOpen) return null;

  const create = async () => {
    const name = displayName.trim();
    if (!name || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await onCreate(name);
      setDisplayName(current => current === displayName ? '' : current);
    } catch {
      setError('명의자를 추가하지 못했습니다. 이름과 최신 상태를 확인해 주세요.');
    } finally {
      setSubmitting(false);
    }
  };

  const rename = async (profile: AssetOwnerProfileWireView) => {
    const name = (
      await showPrompt({
        title: '명의자 이름 변경',
        message: '새 명의자 이름을 입력해 주세요.',
        initialValue: profile.displayName,
        confirmLabel: '변경',
      })
    )?.trim();
    if (!name || name === profile.displayName) return;
    setError(null);
    try {
      await onRename(profile, name);
    } catch {
      setError('명의자 이름을 변경하지 못했습니다. 최신 상태를 확인해 주세요.');
    }
  };

  return (
    <ModalOverlay onClose={onClose}>
      <div className="my-auto flex max-h-[calc(100dvh-2rem)] w-full max-w-sm flex-col overflow-hidden rounded-2xl bg-white p-5 shadow-xl">
        <div className="winter-dialog-header -mx-5 -mt-5 mb-3 flex shrink-0 items-center justify-between gap-2 px-5 py-4">
          <div className="min-w-0">
            <h2 className="font-semibold">자산 명의자 추가</h2>
            <p className="mt-1 break-keep text-xs text-emerald-50/90">
              로그인 계정이나 가구원 권한은 만들지 않습니다.
            </p>
          </div>
          <button onClick={onClose} aria-label="닫기" className="winter-dialog-icon shrink-0 rounded-lg p-2.5">
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-2 border-b border-slate-200 pb-2 focus-within:border-emerald-800">
          <UserRound className="h-5 w-5 text-slate-500" aria-hidden="true" />
          <input
            aria-label="명의자 이름"
            value={displayName}
            onChange={(event) => setDisplayName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229) void create();
            }}
            placeholder="이름"
            className="min-h-11 min-w-0 flex-1 py-2 text-base font-medium text-slate-800 outline-none"
          />
          <button
            onClick={() => void create()}
            disabled={submitting || !displayName.trim()}
            className="winter-dialog-primary min-h-11 rounded-xl px-4 py-2 text-white disabled:bg-slate-300"
          >
            추가
          </button>
        </div>
        {error && <p className="mt-2 text-sm text-red-500">{error}</p>}

        <div className="mt-4 min-h-0 overflow-y-auto overscroll-contain">
          <p className="mb-2 text-[13px] font-semibold text-slate-600">비로그인 명의자</p>
          {profiles
            .filter((profile) => profile.profileType === 'dependent')
            .map((profile) => (
              <div
                key={profile.profileId}
                className="flex min-h-14 items-center justify-between gap-2 border-b border-slate-100 last:border-b-0"
              >
                <span className="break-all font-medium text-slate-800">{profile.displayName}</span>
                <button onClick={() => void rename(profile)} className="min-h-11 shrink-0 px-1 text-sm font-medium text-emerald-800">
                  이름 변경
                </button>
              </div>
            ))}
          {profiles.every((profile) => profile.profileType !== 'dependent') && (
            <p className="text-sm text-slate-500">추가된 비로그인 명의자가 없습니다.</p>
          )}
        </div>
      </div>
    </ModalOverlay>
  );
}
