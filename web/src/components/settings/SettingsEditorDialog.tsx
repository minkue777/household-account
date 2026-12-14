'use client';

import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { Check, Trash2, X } from 'lucide-react';
import ModalOverlay from '@/components/common/ModalOverlay';

interface SettingsEditorDialogProps {
  title: string;
  submitLabel: '추가' | '저장';
  pending: boolean;
  canSave: boolean;
  error: string;
  readWarning?: ReactNode;
  onDelete?: () => void;
  onSave: () => Promise<void>;
  onClose: () => void;
  children: ReactNode;
}

export default function SettingsEditorDialog({
  title, submitLabel, pending, canSave, error, readWarning, onSave, onClose, onDelete, children,
}: SettingsEditorDialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    const dialog = dialogRef.current!;
    if (!dialog.contains(document.activeElement)) closeRef.current?.focus({ preventScroll: true });

    // 모바일 키보드가 레이아웃 높이를 바꾸지 않아도 보이는 영역에 버튼과 입력란을 맞춘다.
    const viewport = window.visualViewport;
    if (!viewport) return;
    const fit = () => {
      dialog.style.top = `${viewport.offsetTop + viewport.height / 2}px`;
      dialog.style.maxHeight = `calc(${viewport.height}px - 2rem)`;
    };
    const resize = () => {
      fit();
      const field = document.activeElement;
      if (field instanceof HTMLInputElement && dialog.contains(field)) {
        field.scrollIntoView({ block: 'nearest' });
      }
    };
    fit();
    viewport.addEventListener('resize', resize);
    viewport.addEventListener('scroll', fit);
    return () => {
      viewport.removeEventListener('resize', resize);
      viewport.removeEventListener('scroll', fit);
    };
  }, []);

  return (
    <ModalOverlay
      onClose={pending ? undefined : onClose}
      className="fixed inset-0 z-[9999] bg-slate-900/45 backdrop-blur-[5px]"
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="absolute inset-x-4 top-1/2 mx-auto flex max-h-[calc(100dvh-2rem)] max-w-md -translate-y-1/2 flex-col overflow-hidden rounded-[20px] bg-white tracking-tight text-slate-800 shadow-xl"
        onKeyDown={event => {
          if (event.key === 'Escape' && !pending && !event.nativeEvent.isComposing) onClose();
          if (event.key !== 'Tab') return;
          const controls = event.currentTarget.querySelectorAll<HTMLElement>('button:enabled, input:enabled');
          const first = controls[0];
          const last = controls[controls.length - 1];
          if (event.target === (event.shiftKey ? first : last)) {
            event.preventDefault();
            (event.shiftKey ? last : first).focus();
          }
        }}
      >
        <form
          className="flex min-h-0 flex-col"
          onSubmit={event => {
            event.preventDefault();
            if (canSave && !pending) void onSave();
          }}
        >
          <div className="winter-dialog-header flex shrink-0 items-center gap-2 py-3 pl-5 pr-3">
            <h2 className="text-xl font-bold">{title}</h2>
            <span className="winter-dialog-ornaments" aria-hidden />
            {onDelete && (
              <button type="button" className="winter-dialog-icon rounded-lg" aria-label="삭제" disabled={pending} onClick={onDelete}>
                <Trash2 aria-hidden size={19} />
              </button>
            )}
            <button ref={closeRef} type="button" className="winter-dialog-icon rounded-lg" aria-label="닫기" disabled={pending} onClick={onClose}>
              <X aria-hidden size={22} />
            </button>
          </div>
          <div className="min-h-0 overflow-y-auto overscroll-contain px-4 sm:px-5 [&_input]:scroll-my-3">
            {readWarning}
            <fieldset disabled={pending} className="min-w-0">
              {children}
            </fieldset>
          </div>
          <div className="shrink-0 border-t border-slate-100 p-4">
            {error && <p role="alert" className="mb-3 break-words text-sm text-red-700">{error}</p>}
            <div className="grid grid-cols-2 gap-2 font-semibold">
              <button type="button" disabled={pending} onClick={onClose} className="h-12 rounded-xl bg-slate-100 text-slate-700">취소</button>
              <button type="submit" disabled={pending || !canSave} className="winter-dialog-primary flex h-12 items-center justify-center gap-1.5 rounded-xl text-white disabled:bg-slate-300">
                <Check aria-hidden size={18} />
                {pending ? '저장 중…' : submitLabel}
              </button>
            </div>
          </div>
        </form>
      </div>
    </ModalOverlay>
  );
}
