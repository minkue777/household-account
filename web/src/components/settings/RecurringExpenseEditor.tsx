'use client';

import { useState, type ReactNode } from 'react';
import { NotebookPen, Store } from 'lucide-react';
import CategorySelector from '@/components/common/CategorySelector';
import type { CreateRecurringExpenseInput, RecurringExpense } from '@/types/recurring';
import SettingsEditorDialog from './SettingsEditorDialog';

interface RecurringExpenseEditorProps {
  expense?: RecurringExpense;
  pending: boolean;
  error: string;
  readWarning: ReactNode;
  onSave: (input: CreateRecurringExpenseInput) => Promise<void>;
  onClose: () => void;
}

export default function RecurringExpenseEditor({
  expense, pending, error, readWarning, onSave, onClose,
}: RecurringExpenseEditorProps) {
  const [merchant, setMerchant] = useState(expense?.merchant ?? '');
  const [amount, setAmount] = useState(expense?.amount.toString() ?? '');
  const [day, setDay] = useState(expense?.dayOfMonth.toString() ?? '');
  const [category, setCategory] = useState(expense?.category ?? '');
  const [memo, setMemo] = useState(expense?.memo ?? '');
  const validAmount = Number.isSafeInteger(Number(amount)) && Number(amount) > 0;
  const validDay = Number.isInteger(Number(day)) && Number(day) >= 1 && Number(day) <= 31;

  return (
    <SettingsEditorDialog
      title={expense ? '정기 지출 편집' : '새 정기 지출 추가'}
      submitLabel={expense ? '저장' : '추가'}
      canSave={!!merchant.trim() && validAmount && validDay && !!category}
      pending={pending}
      error={error}
      readWarning={readWarning}
      onClose={onClose}
      onSave={() => onSave({
        merchant: merchant.trim(), amount: Number(amount), dayOfMonth: Number(day), category, memo: memo.trim(),
      })}
    >
      <label className="block pt-5 font-semibold">
        가맹점명
        <span className="mt-2 flex h-12 items-center gap-2 rounded-xl border border-slate-200 px-3 focus-within:border-emerald-700">
          <Store aria-hidden size={18} className="shrink-0 text-slate-500" />
          <input
            autoFocus={!expense}
            value={merchant}
            onChange={event => setMerchant(event.target.value)}
            placeholder="예: 삼성생명"
            enterKeyHint="next"
            className="h-full min-w-0 flex-1 bg-transparent font-medium outline-none placeholder:text-sm placeholder:font-normal"
          />
        </span>
      </label>
      <div className="mt-4 grid grid-cols-[1.4fr_1fr] gap-3">
        <label className="min-w-0 font-semibold">
          금액
          <span className="mt-2 flex h-12 items-center gap-1 rounded-xl border border-slate-200 px-3 focus-within:border-emerald-700">
            <input
              type="number" inputMode="numeric" min="1" step="1" aria-label="금액"
              value={amount} onChange={event => setAmount(event.target.value)}
              aria-invalid={!!amount && !validAmount}
              placeholder="50000"
              className="h-full min-w-0 flex-1 bg-transparent text-right outline-none placeholder:font-normal"
            />
            <span className="text-sm font-medium text-slate-600">원</span>
          </span>
        </label>
        <label className="min-w-0 font-semibold">
          결제일
          <span className="mt-2 flex h-12 items-center gap-1 rounded-xl border border-slate-200 px-2.5 focus-within:border-emerald-700">
            <span className="shrink-0 text-sm font-medium text-slate-600">매월</span>
            <input
              type="number" inputMode="numeric" min="1" max="31" step="1" aria-label="결제일"
              value={day} onChange={event => setDay(event.target.value)}
              aria-invalid={!!day && !validDay}
              placeholder="15"
              className="h-full min-w-0 flex-1 bg-transparent text-right outline-none placeholder:font-normal"
            />
            <span className="text-sm font-medium text-slate-600">일</span>
          </span>
        </label>
      </div>
      {amount && !validAmount && <p role="alert" className="mt-2 text-sm text-red-700">금액은 1원 이상 정수로 입력해 주세요.</p>}
      {day && !validDay && <p role="alert" className="mt-2 text-sm text-red-700">결제일은 1일부터 31일 사이로 입력해 주세요.</p>}
      <fieldset className="my-5 min-w-0">
        <legend className="mb-2 font-semibold">카테고리</legend>
        <CategorySelector tone="emerald" value={category} onChange={setCategory} />
      </fieldset>
      <label className="flex items-center gap-2 border-t border-slate-100 focus-within:text-emerald-800">
        <NotebookPen aria-hidden size={17} className="shrink-0 text-slate-500" />
        <span className="w-16 shrink-0 text-[15px] font-medium">메모</span>
        <input
          aria-label="메모 (선택)" value={memo} onChange={event => setMemo(event.target.value)}
          placeholder="예: 보험료"
          className="h-14 min-w-0 flex-1 bg-transparent outline-none placeholder:text-sm placeholder:text-slate-500"
        />
      </label>
    </SettingsEditorDialog>
  );
}
