import type { ReactNode } from 'react';
import { X } from 'lucide-react';
import ModalOverlay from '@/components/common/ModalOverlay';

interface ExpenseDialogProps {
  title: '지출 추가' | '지출 수정';
  detail: string;
  onClose: () => void;
  isSubmitting: boolean;
  children: ReactNode;
}

export default function ExpenseDialog({ title, detail, onClose, isSubmitting, children }: ExpenseDialogProps) {
  return (
    <ModalOverlay
      className="fixed inset-0 z-[9999] flex items-start justify-center overflow-x-hidden overflow-y-auto bg-slate-900/45 p-4 backdrop-blur-[5px]"
      onClose={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="winter-expense-editor my-auto w-full min-w-0 max-w-md overflow-x-hidden rounded-[21px] bg-white p-6 shadow-xl"
      >
        <fieldset disabled={isSubmitting} className="min-w-0">
          <div className="winter-expense-heading" data-edit={title === '지출 수정'}>
            <h3>{title}</h3>
            <p className="mt-1 break-words text-[12.5px] leading-[18px] text-rose-50">{detail}</p>
            <button
              type="button"
              onClick={onClose}
              className="winter-dialog-icon absolute right-1.5 top-1.5 rounded-lg"
              aria-label="닫기"
            >
              <X className="h-[22px] w-[22px]" />
            </button>
          </div>
          {children}
        </fieldset>
      </div>
    </ModalOverlay>
  );
}
