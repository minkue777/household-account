import type { ReactNode } from 'react';
import { X } from 'lucide-react';
import ModalOverlay from '@/components/common/ModalOverlay';

interface ExpenseDialogProps {
  title: '지출 추가' | '지출 수정' | '지출 내역 분리' | '수입 추가' | '수입 수정';
  detail: string;
  onClose: () => void;
  isSubmitting: boolean;
  children: ReactNode;
}

export default function ExpenseDialog({ title, detail, onClose, isSubmitting, children }: ExpenseDialogProps) {
  const isIncome = title === '수입 추가' || title === '수입 수정';
  return (
    <ModalOverlay
      className="fixed inset-0 z-[9999] flex items-start justify-center overflow-x-hidden overflow-y-auto bg-slate-900/45 p-4 backdrop-blur-[5px]"
      onClose={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        data-income={isIncome}
        className="winter-expense-editor my-auto w-full min-w-0 max-w-md overflow-x-hidden rounded-[21px] bg-white p-6 shadow-xl"
      >
        <fieldset disabled={isSubmitting} className="min-w-0">
          <div
            className={isIncome ? 'winter-dialog-header -mx-6 -mt-6 mb-1 flex items-center gap-3 py-4 pl-6 pr-2' : 'winter-expense-heading'}
            data-edit={title === '지출 수정'}
          >
            <div className="min-w-0">
              <h3 className="text-[21px] font-[710] tracking-[-.035em]">{title}</h3>
              <p className="mt-1 text-[12.5px] leading-[18px] text-white/95 [overflow-wrap:anywhere]">{detail}</p>
            </div>
            {isIncome && <span aria-hidden="true" className="winter-dialog-ornaments" />}
            <button
              type="button"
              onClick={onClose}
              className={`winter-dialog-icon shrink-0 rounded-lg ${isIncome ? '' : 'absolute right-1.5 top-1.5'}`}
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
