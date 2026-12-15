'use client';

import { useState, useEffect, useRef } from 'react';
import { useSettingsMutation } from './useSettingsMutation';
import ExpenseCategoryBadge from '@/components/expense/ExpenseCategoryBadge';
import RecurringExpenseEditor from './RecurringExpenseEditor';
import SettingsSectionButton from './SettingsSectionButton';
import { useSettingsSectionExpansion } from './useSettingsSectionExpansion';
import { useHousehold } from '@/contexts/HouseholdContext';
import {
  type RecurringExpense,
  type CreateRecurringExpenseInput,
  subscribeToRecurringExpenses,
  addRecurringExpense,
  updateRecurringExpense,
  deleteRecurringExpense,
} from '@/lib/recurringExpenseService';
import ConfirmDialog from '@/components/common/ConfirmDialog';
import { Clock, Edit2, Plus, Trash2 } from 'lucide-react';

export default function RecurringExpenseSettings() {
  const { householdKey, remoteReadEpoch = 0 } = useHousehold();

  const mutation = useSettingsMutation(householdKey);

  // 섹션 펼침/접힘 상태
  const [isRecurringOpen, setIsRecurringOpen] = useSettingsSectionExpansion();

  // 정기 지출 상태
  const [recurringExpenses, setRecurringExpenses] = useState<RecurringExpense[]>([]);
  const [recurringLoading, setRecurringLoading] = useState(true);
  const [recurringReadError, setRecurringReadError] = useState(false);
  const [recurringReadEpoch, setRecurringReadEpoch] = useState(0);
  const [editor, setEditor] = useState<RecurringExpense | 'new' | null>(null);
  const [pendingDeleteRecurring, setPendingDeleteRecurring] = useState<RecurringExpense | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const recurringHousehold = useRef(householdKey);

  // 정기 지출 구독
  useEffect(() => {
    let active = true;
    setRecurringReadError(false);
    if (recurringHousehold.current !== householdKey) {
      recurringHousehold.current = householdKey;
      setRecurringExpenses([]);
      setPendingDeleteRecurring(null);
      setEditor(null);
    }
    if (!householdKey) {
      setRecurringExpenses([]);
      setRecurringLoading(false);
      return () => {};
    }

    setRecurringLoading(true);

    const unsubscribeRecurring = subscribeToRecurringExpenses(householdKey, (expenses) => {
      if (!active) return;
      setRecurringExpenses(expenses);
      setRecurringLoading(false);
      setRecurringReadError(false);
    }, () => {
      if (!active) return;
      setRecurringReadError(true);
      setRecurringLoading(false);
    });

    return () => {
      active = false;
      unsubscribeRecurring();
    };
  }, [householdKey, remoteReadEpoch, recurringReadEpoch]);

  const openEditor = (button: HTMLButtonElement, expense: RecurringExpense | 'new') => {
    trigger.current = button;
    mutation.clearError();
    setEditor(expense);
  };

  const closeEditor = () => {
    mutation.clearError();
    setEditor(null);
    trigger.current?.focus({ preventScroll: true });
  };

  const handleSaveRecurring = async (input: CreateRecurringExpenseInput) => {
    if (!householdKey || !editor) return;
    await mutation.run(
      () => editor === 'new'
        ? addRecurringExpense(householdKey, input)
        : updateRecurringExpense(editor.id, input, editor.aggregateVersion ?? 1),
      closeEditor,
    );
  };

  const handleDeleteRecurring = async () => {
    if (!pendingDeleteRecurring) return;

    await mutation.run(() => deleteRecurringExpense(pendingDeleteRecurring.id, pendingDeleteRecurring.aggregateVersion ?? 1),
      () => setPendingDeleteRecurring(null));
  };

  const readWarning = recurringReadError && (
    <p role="alert" className="p-4 text-sm text-red-600">
      정기 지출을 불러오지 못했습니다.
      <button type="button" className="ml-3 underline" onClick={() => setRecurringReadEpoch(value => value + 1)}>
        다시 시도
      </button>
    </p>
  );

  return (
    <div>
      <SettingsSectionButton
        icon={Clock}
        title="정기 지출"
        summary={recurringLoading ? '로딩중...' : recurringReadError ? '조회 실패' : `${recurringExpenses.length}개`}
        expanded={isRecurringOpen}
        highlightExpanded={false}
        onClick={() => setIsRecurringOpen(!isRecurringOpen)}
      />

      {isRecurringOpen && (
        <div className="border-t border-slate-100">
          {editor ? (
            <RecurringExpenseEditor
              expense={editor === 'new' ? undefined : editor}
              pending={mutation.pending}
              error={mutation.error}
              readWarning={readWarning}
              onSave={handleSaveRecurring}
              onClose={closeEditor}
            />
          ) : readWarning}
          {mutation.error && !editor && !pendingDeleteRecurring && <p role="alert" className="p-3 text-sm text-red-600">{mutation.error}</p>}
          <fieldset disabled={mutation.pending && !editor} className="min-w-0">
            {recurringLoading ? (
              <div className="p-8 text-center text-slate-400">로딩중...</div>
            ) : recurringExpenses.length === 0 && !recurringReadError ? (
              <div className="p-8 text-center text-slate-400">
                등록된 정기 지출이 없습니다.
              </div>
            ) : (
              <div className="divide-y divide-slate-100">
                {recurringExpenses.map((expense) => (
                  <div key={expense.id} className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-2 py-3 pl-3 pr-1.5 sm:gap-x-3 sm:pl-4 sm:pr-2">
                    <div className="flex flex-col items-center gap-0.5">
                      <ExpenseCategoryBadge category={expense.category} />
                      {!expense.isActive && <span className="text-xs font-medium text-slate-500">비활성</span>}
                    </div>
                    <div className="min-w-0">
                      <div className={`truncate text-[15px] font-semibold ${expense.isActive ? 'text-slate-800' : 'text-slate-500'}`}>
                        {expense.merchant}
                      </div>
                      <div className="mt-0.5 break-keep text-[13px] leading-5 tabular-nums text-slate-500 [overflow-wrap:anywhere]">
                        매월 {expense.dayOfMonth}일 · {expense.amount.toLocaleString()}원
                      </div>
                    </div>
                    <div className="flex items-center">
                      <button
                        type="button"
                        role="switch"
                        aria-checked={expense.isActive}
                        aria-label={`${expense.merchant} 정기 지출 자동 등록`}
                        title={expense.isActive ? '비활성화' : '활성화'}
                        onClick={() => void mutation.run(() => updateRecurringExpense(
                          expense.id, { isActive: !expense.isActive }, expense.aggregateVersion ?? 1,
                        ))}
                        className="grid h-11 w-12 place-items-center rounded-lg focus-visible:outline-offset-[-2px]"
                      >
                        <span aria-hidden className={`flex h-6 w-10 items-center rounded-full px-[3px] ${expense.isActive ? 'bg-[#254967]' : 'bg-slate-300'}`}>
                          <span className={`h-[18px] w-[18px] rounded-full bg-white shadow-sm motion-safe:transition-transform ${expense.isActive ? 'translate-x-4' : ''}`} />
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={event => openEditor(event.currentTarget, expense)}
                        className="grid h-11 w-10 place-items-center rounded-lg text-slate-500 active:text-slate-900 [@media(hover:hover)]:hover:text-slate-900"
                        aria-label={`${expense.merchant} 정기 지출 수정`}
                        title="수정"
                      >
                        <Edit2 aria-hidden size={17} strokeWidth={1.8} />
                      </button>
                      <button
                        type="button"
                        onClick={() => { mutation.clearError(); setPendingDeleteRecurring(expense); }}
                        className="grid h-11 w-10 place-items-center rounded-lg text-slate-500 active:text-red-600 [@media(hover:hover)]:hover:text-red-600"
                        aria-label={`${expense.merchant} 정기 지출 삭제`}
                        title="삭제"
                      >
                        <Trash2 aria-hidden size={17} strokeWidth={1.8} />
                      </button>
                    </div>
                    {expense.memo && (
                      <div className="col-span-2 col-start-2 mt-0.5 truncate pr-2 text-[13px] text-slate-500">{expense.memo}</div>
                    )}
                  </div>
                ))}
              </div>
            )}

            <button
              type="button"
              onClick={event => openEditor(event.currentTarget, 'new')}
              className="flex w-full items-center justify-center gap-2 border-t border-slate-100 p-4 font-semibold text-emerald-800 active:bg-slate-50 [@media(hover:hover)]:hover:text-emerald-950"
            >
              <Plus aria-hidden size={19} />
              새 정기 지출 추가
            </button>
          </fieldset>
        </div>
      )}

      <ConfirmDialog
        isOpen={!!pendingDeleteRecurring}
        title="정기 지출 삭제"
        message={
          pendingDeleteRecurring
            ? `"${pendingDeleteRecurring.merchant}" 정기 지출을 삭제하시겠습니까?`
            : ''
        }
        confirmLabel="삭제"
        cancelLabel="취소"
        variant="danger"
        pending={mutation.pending}
        error={mutation.error}
        onConfirm={() => {
          void handleDeleteRecurring();
        }}
        onCancel={() => setPendingDeleteRecurring(null)}
      />
    </div>
  );
}
