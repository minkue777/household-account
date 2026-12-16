'use client';

import { useEffect, useRef, useState } from 'react';
import { CalendarDays, Check, Info, Share2, Split, Trash2, Undo2 } from 'lucide-react';
import { getLedgerPrimaryText } from '@/lib/utils/ledgerDisplay';
import ConfirmDialog from '@/components/common/ConfirmDialog';
import { useCategoryContext } from '@/contexts/CategoryContext';
import { Expense, TransactionType } from '@/types/expense';
import { useMonthlySplitInput } from '@/lib/utils/useMonthlySplitInput';
import { parseValidSplitMonths, splitMonthsMinMessage } from '@/lib/utils/splitMonths';
import { isCommandUpdateRequired } from '@/platform/functions-api/commandUpdateRequired';
import {
  buildExpenseUpdates,
  parsePositiveExpenseAmount,
  ExpenseUpdates,
} from '@/lib/utils/expenseForm';
import { useExpenseFormState } from '@/lib/utils/useExpenseFormState';
import ExpenseDialog from './ExpenseDialog';
import ExpenseFormFields from '@/components/expense/ExpenseFormFields';
import ExpenseActionButtons from '@/components/expense/ExpenseActionButtons';
import { useAppDialog } from '@/contexts/AppDialogContext';
import { normalizeExpenseTags, validateExpenseTags } from '@/lib/utils/expenseTags';

interface ExpenseEditModalProps {
  expense: Expense;
  isOpen: boolean;
  onClose: () => void;
  onSave: (updates: ExpenseUpdates, rememberForNextTime?: boolean) => Promise<void> | void;
  allowRememberMerchant?: boolean;
  onUnmerge?: () => void;
  onOpenSplit?: () => void;
  onSplitMonths?: (months: number) => void;
  onCancelSplitGroup?: () => Promise<void> | void;
  onRestoreItemSplit?: () => Promise<void> | void;
  onUpdateSplitGroup?: (newMonths: number) => void;
  onDelete?: () => Promise<void> | void;
  onNotifyPartner?: () => Promise<void> | void;
  transactionType: TransactionType;
  availableTags?: string[];
}

type ExpenseActionConfirmType = 'unmerge' | 'updateSplitGroup';

export default function ExpenseEditModal({
  expense,
  isOpen,
  onClose,
  onSave,
  allowRememberMerchant = false,
  onUnmerge,
  onOpenSplit,
  onSplitMonths,
  onCancelSplitGroup,
  onRestoreItemSplit,
  onUpdateSplitGroup,
  onDelete,
  onNotifyPartner,
  transactionType,
  availableTags,
}: ExpenseEditModalProps) {
  const { getCategoryLabel } = useCategoryContext();
  const { showAlert } = useAppDialog();
  const isIncome = transactionType === 'income';
  const transactionLabel = isIncome ? '수입' : '지출';

  const {
    merchant,
    amount,
    category,
    memo,
    date,
    tags,
    tagInput,
    setMerchant,
    setAmount,
    setCategory,
    setMemo,
    setDate,
    setTags,
    setTagInput,
  } = useExpenseFormState({
    initial: {
      merchant: expense.merchant,
      amount: expense.amount.toString(),
      category: expense.category,
      memo: expense.memo || '',
      date: expense.date,
      tags: normalizeExpenseTags(expense.tags),
    },
  });

  const [rememberMerchant, setRememberMerchant] = useState(false);
  const {
    splitMonthsInput,
    showSplitInput,
    splitMonthsError,
    toggleSplitInput,
    handleSplitMonthsInputChange,
    getValidSplitMonths,
  } = useMonthlySplitInput();
  const [editSplitInput, setEditSplitInput] = useState(String(expense.splitTotal || 2));
  const editSplitMonths = parseValidSplitMonths(editSplitInput);
  const [showEditSplitGroup, setShowEditSplitGroup] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [pendingActionConfirm, setPendingActionConfirm] = useState<ExpenseActionConfirmType | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isMutationPending, setIsMutationPending] = useState(false);
  const isSubmittingRef = useRef(false);
  const isOpenRef = useRef(isOpen);
  const mergedItemCount = expense.mergeLeafIds?.length
    ?? expense.mergedFrom?.length
    ?? 0;

  const displayCardLabel = (() => {
    if (!expense.cardLastFour) {
      return '';
    }

    const localCurrencyMatch = expense.cardLastFour.match(/^(경기지역화폐|대전사랑카드|세종지역화폐|여민전)\((.+)\)$/);
    if (localCurrencyMatch) {
      return localCurrencyMatch[1] === '세종지역화폐' || localCurrencyMatch[1] === '여민전'
        ? `세종지역화폐(${localCurrencyMatch[2]})`
        : `지역(${localCurrencyMatch[2]})`;
    }

    if (expense.cardLastFour === '경기지역화폐' || expense.cardLastFour === '대전사랑카드') {
      return '지역';
    }

    if (expense.cardLastFour === '세종지역화폐' || expense.cardLastFour === '여민전') {
      return '세종지역화폐';
    }

    if (expense.cardLastFour === '온누리상품권') {
      return '온누리';
    }

    return expense.cardLastFour;
  })();

  useEffect(() => {
    isOpenRef.current = isOpen;
    return () => { isOpenRef.current = false; };
  }, [isOpen]);

  const runMutation = async (action: '수정' | '삭제', mutate: () => Promise<void> | void) => {
    if (isSubmittingRef.current) return;

    isSubmittingRef.current = true;
    setIsSubmitting(true);
    // Keep this editor's draft while the optimistic list is visible.
    setIsMutationPending(true);
    try {
      await mutate();
      if (isOpenRef.current) onClose();
    } catch (error) {
      // A response from an abandoned editor must not affect the new selection.
      if (!isOpenRef.current || isCommandUpdateRequired(error)) return;
      const detail = error instanceof Error && error.message.trim() !== ''
        ? `\n\n${error.message}`
        : '';
      const failure = action === '수정'
        ? `${transactionLabel} 수정을 저장하지 못했습니다.`
        : `${transactionLabel}을 삭제하지 못했습니다.`;
      await showAlert(
        `${failure} 최신 내역을 확인한 뒤 다시 시도해 주세요.${detail}`,
        `${transactionLabel} ${action} 실패`
      );
    } finally {
      isSubmittingRef.current = false;
      setIsSubmitting(false);
      setIsMutationPending(false);
    }
  };

  const expenseChanges = (nextTags: string[]) => buildExpenseUpdates({
    original: expense,
    draft: { merchant, amountInput: amount, category, memo, date, tags: nextTags },
  });

  // 기존 거래의 분할 명령은 편집값을 받지 않고 서버에 저장된 원본만 사용합니다.
  const needsSave = () => {
    const changes = expenseChanges([...tags, tagInput]);
    return !date || changes === null || Object.keys(changes).length > 0;
  };
  const saveBeforeSplit = (showSplitInput || showEditSplitGroup) && needsSave();

  const handleSave = async () => {
    if (isSubmittingRef.current || !date) {
      return;
    }

    let updates: ExpenseUpdates;

    if (isIncome) {
      const item = memo.trim();
      const parsedAmount = parsePositiveExpenseAmount(amount);
      if (!item || parsedAmount === null) {
        return;
      }

      updates = {};
      if (parsedAmount !== expense.amount) {
        updates.amount = parsedAmount;
      }
      if (item !== (expense.memo || '')) {
        updates.memo = item;
      }
      if (date !== expense.date) {
        updates.date = date;
      }
    } else {
      const tagDraft = validateExpenseTags([...tags, tagInput], expense.tags);
      if ('error' in tagDraft) {
        await showAlert(tagDraft.error);
        return;
      }
      const expenseUpdates = expenseChanges(tagDraft.tags);

      if (expenseUpdates === null) {
        return;
      }
      updates = expenseUpdates;
    }

    await runMutation('수정', () => {
      if (Object.keys(updates).length > 0) {
        return onSave(updates, allowRememberMerchant && !isIncome && rememberMerchant && category !== expense.category);
      }
    });
  };

  const handleDelete = async () => {
    if (!onDelete || isSubmittingRef.current) return;
    setShowDeleteConfirm(false);
    await runMutation('삭제', onDelete);
  };

  const handleNotifyPartner = async () => {
    if (!onNotifyPartner || isSubmittingRef.current) {
      return;
    }

    isSubmittingRef.current = true;
    setIsSubmitting(true);
    try {
      const pendingNotification = onNotifyPartner();
      onClose();
      await pendingNotification;
    } catch (error) {
      const detail = error instanceof Error && error.message.trim() !== ''
        ? `\n\n${error.message}`
        : '';
      await showAlert(
        `다른 가구원에게 알림을 보내지 못했습니다. 다시 시도해 주세요.${detail}`,
        '알림 전송 실패'
      );
    } finally {
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  const handleCancelSplitGroup = () => {
    if (!onCancelSplitGroup || isSubmittingRef.current) {
      return;
    }

    isSubmittingRef.current = true;
    // 네트워크 명령보다 모달 종료를 먼저 확정합니다. 원장 목록은 서버의
    // 원자적 Firestore snapshot이 기존 분할 항목을 원본으로 한 번에 교체합니다.
    onClose();
    void (async () => {
      try {
        await onCancelSplitGroup();
      } finally {
        isSubmittingRef.current = false;
      }
    })();
  };

  const handleActionConfirm = () => {
    if (pendingActionConfirm === 'unmerge' && onUnmerge) {
      setPendingActionConfirm(null);
      onUnmerge();
      onClose();
      return;
    }

    if (pendingActionConfirm === 'updateSplitGroup' && onUpdateSplitGroup && editSplitMonths !== null) {
      setPendingActionConfirm(null);
      onUpdateSplitGroup(editSplitMonths);
      onClose();
    }
  };

  if (!isOpen || isMutationPending) {
    return null;
  }

  const actionConfirmTitle =
    pendingActionConfirm === 'unmerge'
      ? '합치기 되돌리기'
      : '분할 개월 수 변경';
  const actionConfirmMessage =
    pendingActionConfirm === 'unmerge'
      ? '합치기를 되돌리면 원래 항목들이 복원됩니다. 진행하시겠습니까?'
      : `전체 분할을 ${editSplitMonths}개월로 변경하시겠습니까?`;
  const actionConfirmLabel =
    pendingActionConfirm === 'updateSplitGroup' ? '변경' : '진행';

  const renderExpenseExtraSections = () => (
    <>
      {category !== expense.category && allowRememberMerchant && (
        <label className="mt-4 flex cursor-pointer items-center gap-2 rounded-lg bg-rose-50 p-3">
          <input
            type="checkbox"
            checked={rememberMerchant}
            onChange={(event) => setRememberMerchant(event.target.checked)}
            className="h-4 w-4 shrink-0 rounded accent-[#ba1b31] focus:ring-rose-700"
          />
          <div>
            <span className="text-sm font-medium text-slate-700">이 가맹점 기억하기</span>
            <p className="break-words text-xs text-slate-500">
              다음에 &quot;{expense.merchant}&quot;에서 결제하면 자동으로 {getCategoryLabel(category)}로
              분류합니다.
            </p>
          </div>
        </label>
      )}

      {mergedItemCount > 0 && onUnmerge && (
        <div className="mt-4 rounded-xl bg-slate-50 p-3">
          <div className="mb-2 flex items-center gap-2">
            <Info className="h-4 w-4 text-slate-600" />
            <span className="text-sm font-medium text-slate-800">
              {mergedItemCount}개의 항목이 합쳐져 있습니다
            </span>
          </div>
          {expense.mergedFrom && expense.mergedFrom.length > 0 ? (
            <div className="mb-2 space-y-1 text-xs text-slate-600">
              {expense.mergedFrom.map((item, index) => (
                <div key={index} className="break-words">
                  · {item.merchant} {item.amount.toLocaleString()}원
                </div>
              ))}
            </div>
          ) : (
            <p className="mb-2 text-xs text-slate-600">
              원본 항목은 서버에 안전하게 보존되어 있습니다.
            </p>
          )}
          <button
            onClick={() => setPendingActionConfirm('unmerge')}
            className="flex w-full items-center justify-center gap-2 min-h-11 rounded-xl bg-white px-4 py-2 text-sm font-semibold text-rose-800 ring-1 ring-inset ring-rose-200"
          >
            <Undo2 className="h-4 w-4" />
            합치기 되돌리기
          </button>
        </div>
      )}

      {expense.derivedFromTransactionId && onRestoreItemSplit && (
        <button type="button" className="mt-4 w-full min-h-11 rounded-xl bg-rose-50 px-4 py-2 text-sm font-semibold text-rose-800" onClick={async () => {
          if (isSubmittingRef.current) return;
          isSubmittingRef.current = true;
          try { await onRestoreItemSplit(); onClose(); }
          catch { await showAlert('항목 분할을 되돌리지 못했습니다. 다시 시도해 주세요.'); }
          finally { isSubmittingRef.current = false; }
        }}>항목 분할 되돌리기</button>
      )}

      {expense.splitGroupId && (onCancelSplitGroup || onUpdateSplitGroup) && (
        <div className="mt-4 rounded-xl bg-slate-50 p-3">
          <div className="mb-2 flex items-center gap-2">
            <CalendarDays className="h-4 w-4 text-slate-600" />
            <span className="text-sm font-medium text-slate-800">
              월별 분할 ({expense.splitIndex}/{expense.splitTotal})
            </span>
          </div>

          {showEditSplitGroup ? (
            <div className="space-y-2">
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  aria-label="변경할 분할 개월 수"
                  min="2"
                  max="24"
                  value={editSplitInput}
                  onChange={event => setEditSplitInput(event.target.value)}
                  className="h-11 w-20 rounded-lg border border-slate-300 px-3 text-center focus:outline-rose-700"
                />
                <span className="text-sm text-slate-600">개월로 변경</span>
              </div>
              {editSplitMonths === null && <p role="alert" className="text-sm text-red-700">{splitMonthsMinMessage}</p>}
              <div className="flex gap-2">
                <button
                  onClick={() => {
                    setEditSplitInput(String(expense.splitTotal || 2));
                    setShowEditSplitGroup(false);
                  }}
                  className="min-h-11 flex-1 rounded-xl bg-white px-2 text-sm font-medium text-slate-700 ring-1 ring-inset ring-slate-200"
                >
                  취소
                </button>
                <button
                  disabled={editSplitMonths === null || saveBeforeSplit}
                  onClick={() => {
                    if (onUpdateSplitGroup) {
                      setPendingActionConfirm('updateSplitGroup');
                    }
                  }}
                  className="expense-primary min-h-11 flex-1 rounded-xl px-2 text-sm text-white"
                >
                  변경
                </button>
              </div>
            </div>
          ) : (
            <div className="flex gap-2">
              {onUpdateSplitGroup && (
                <button
                  onClick={() => setShowEditSplitGroup(true)}
                  className="min-h-11 flex-1 rounded-xl bg-white px-2 text-sm font-medium text-slate-700 ring-1 ring-inset ring-slate-200"
                >
                  개월 수 변경
                </button>
              )}
              {onCancelSplitGroup && (
                <button
                  onClick={handleCancelSplitGroup}
                  className="min-h-11 flex-1 rounded-xl bg-rose-50 px-2 text-sm font-semibold text-rose-800"
                >
                  분할 취소
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </>
  );

  const renderExpenseActionRow = () => (
    <div className="expense-edit-actions mt-4 space-y-2">
      {!isIncome && ((onOpenSplit && !expense.splitGroupId) || onNotifyPartner) && (
        <div className="flex gap-2">
          {onOpenSplit && !expense.splitGroupId && (
            <button
              onClick={() => {
                onClose();
                onOpenSplit();
              }}
              className="flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-slate-200 px-4 py-2.5 font-medium text-slate-800 transition-colors hover:bg-slate-300"
            >
              <Split className="h-4 w-4" />
              분리
            </button>
          )}
          {onNotifyPartner && (
            <button
              onClick={() => void handleNotifyPartner()}
              disabled={isSubmitting}
              className="flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-slate-200 px-4 py-2.5 font-medium text-slate-800 transition-colors hover:bg-slate-300"
            >
              <Share2 className="h-4 w-4" />
              알림 보내기
            </button>
          )}
        </div>
      )}

      <ExpenseActionButtons
        leftButton={
          onDelete
            ? {
                label: '삭제',
                onClick: () => setShowDeleteConfirm(true),
                disabled: isSubmitting,
                icon: <Trash2 aria-hidden className="h-4 w-4" />,
              }
            : undefined
        }
        rightButton={
          !isIncome && showSplitInput && onSplitMonths && !saveBeforeSplit
            ? {
                label: '분할 적용',
                onClick: () => {
                  const months = getValidSplitMonths({ alertOnError: true });
                  if (months === null) {
                    return;
                  }
                  onSplitMonths(months);
                  onClose();
                },
              }
            : {
                label: isSubmitting ? '저장 중...' : '저장',
                onClick: () => void handleSave(),
                disabled: isSubmitting || !date || parsePositiveExpenseAmount(amount) === null
                  || (isIncome ? !memo.trim() : !merchant.trim()),
                icon: <Check aria-hidden className="h-4 w-4" />,
              }
        }
      />
    </div>
  );

  return (
    <>
      <ExpenseDialog
        title={isIncome ? '수입 수정' : '지출 수정'}
        detail={
          <>
            {expense.date}
            {expense.time && ` · ${expense.time}`}
            {displayCardLabel && <> · <span className="inline-block max-w-full">{displayCardLabel}</span></>}
          </>
        }
        onClose={onClose}
        isSubmitting={isSubmitting}
      >
        <ExpenseFormFields
          transactionType={transactionType}
          merchant={merchant}
          onMerchantChange={setMerchant}
          amount={amount}
          onAmountChange={setAmount}
          category={category}
          onCategoryChange={setCategory}
          memo={memo}
          onMemoChange={setMemo}
          tags={tags}
          onTagsChange={setTags}
          tagInput={tagInput}
          onTagInputChange={setTagInput}
          availableTags={availableTags}
          date={date}
          onDateChange={setDate}
          monthlySplit={{
            enabled: Boolean(onSplitMonths && !expense.splitGroupId),
            showSplitInput: showSplitInput && !saveBeforeSplit,
            saveBeforeSplit,
            splitMonthsInput,
            splitMonthsError,
            onToggle: toggleSplitInput,
            onSplitMonthsInputChange: handleSplitMonthsInputChange,
          }}
        />
        {!isIncome && renderExpenseExtraSections()}
        {renderExpenseActionRow()}
      </ExpenseDialog>

      <ConfirmDialog
        isOpen={showDeleteConfirm}
        title={`${transactionLabel} 삭제`}
        message={`${getLedgerPrimaryText(expense, transactionType)} · ${expense.amount.toLocaleString('ko-KR')}원\n이 ${transactionLabel} 내역을 삭제할까요?`}
        confirmLabel="삭제"
        cancelLabel="취소"
        variant="danger"
        onConfirm={() => void handleDelete()}
        onCancel={() => setShowDeleteConfirm(false)}
      />

      <ConfirmDialog
        isOpen={pendingActionConfirm !== null}
        title={actionConfirmTitle}
        message={actionConfirmMessage}
        confirmLabel={actionConfirmLabel}
        cancelLabel="취소"
        onConfirm={handleActionConfirm}
        onCancel={() => setPendingActionConfirm(null)}
      />
    </>
  );
}
