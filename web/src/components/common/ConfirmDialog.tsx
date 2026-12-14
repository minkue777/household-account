'use client';

import { useId, type ReactNode } from 'react';
import { CircleAlert, CircleHelp, PencilLine } from 'lucide-react';
import ModalOverlay from './ModalOverlay';

interface ConfirmDialogProps {
  isOpen: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  variant?: 'danger' | 'default';
  pending?: boolean;
  error?: string;
  children?: ReactNode;
  onConfirm: () => void;
  onCancel?: () => void;
}

export default function ConfirmDialog({
  isOpen,
  title,
  message,
  confirmLabel = '확인',
  cancelLabel = '취소',
  variant = 'default',
  pending = false,
  error,
  children,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const description = useId();
  if (!isOpen) return null;

  const danger = variant === 'danger';
  const Icon = danger || !onCancel ? CircleAlert : children ? PencilLine : CircleHelp;
  const action = 'min-h-12 min-w-0 flex-1 rounded-xl px-3 py-2 font-semibold disabled:opacity-60';

  return (
    <ModalOverlay className="fixed inset-0 z-[10000] flex items-start justify-center overflow-y-auto bg-slate-950/40 p-4 backdrop-blur-sm">
      <form
        role="dialog"
        aria-modal="true"
        aria-label={title}
        aria-describedby={description}
        aria-busy={pending}
        className="my-auto w-full max-w-sm overflow-hidden rounded-2xl bg-white shadow-xl"
        onSubmit={event => {
          event.preventDefault();
          event.stopPropagation();
          if (!pending) onConfirm();
        }}
        onKeyDown={event => {
          if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
            event.stopPropagation();
            if (!pending) (onCancel ?? onConfirm)();
          }
        }}
      >
        <div className="winter-dialog-header flex items-center gap-2.5 px-5 py-4" data-danger={danger}>
          <Icon aria-hidden size={21} className="shrink-0" />
          <h3 className="text-lg font-semibold tracking-tight [overflow-wrap:anywhere]">{title}</h3>
        </div>
        <div className="p-5">
          <p id={description} className="whitespace-pre-line break-keep text-[15px] leading-6 text-slate-700 [overflow-wrap:anywhere]">
            {message}
          </p>
          {children}
          {error && <p role="alert" className="mt-3 break-words text-sm text-red-700">{error}</p>}
          <div className="mt-5 flex gap-2.5">
            {onCancel && (
              <button
                type="button"
                autoFocus={danger && !children}
                onClick={onCancel}
                disabled={pending}
                className={`${action} bg-slate-100 text-slate-700 hover:bg-slate-200`}
              >
                {cancelLabel}
              </button>
            )}
            <button
              type="submit"
              autoFocus={!children && (!danger || !onCancel)}
              disabled={pending}
              className={`${action} text-white disabled:bg-slate-400 ${danger ? 'bg-[#ba1b31] hover:bg-[#a41529]' : 'winter-dialog-primary'}`}
            >
              {confirmLabel}
            </button>
          </div>
        </div>
      </form>
    </ModalOverlay>
  );
}
