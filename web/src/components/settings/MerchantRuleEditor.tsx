'use client';

import { useState, type ReactNode } from 'react';
import { Check, NotebookPen, Search, Store, X } from 'lucide-react';
import CategorySelector from '@/components/common/CategorySelector';
import ModalOverlay from '@/components/common/ModalOverlay';
import {
  MATCH_TYPE_DESCRIPTIONS, MATCH_TYPE_LABELS,
  type CreateMerchantRuleInput, type MatchType, type MerchantRule,
} from '@/types/merchant';

interface MerchantRuleEditorProps {
  rule?: MerchantRule;
  pending: boolean;
  error: string;
  readWarning: ReactNode;
  onSave: (input: CreateMerchantRuleInput) => Promise<void>;
  onClose: () => void;
}

export default function MerchantRuleEditor({
  rule, pending, error, readWarning, onSave, onClose,
}: MerchantRuleEditorProps) {
  const title = rule ? '규칙 편집' : '새 규칙 추가';
  const [keyword, setKeyword] = useState(rule?.merchantKeyword ?? '');
  const [matchType, setMatchType] = useState<MatchType>(rule?.matchType || (rule?.exactMatch ? 'exact' : 'contains'));
  const [category, setCategory] = useState(rule?.mapping?.category || rule?.category || '');
  const [merchant, setMerchant] = useState(rule?.mapping?.merchant ?? '');
  const [memo, setMemo] = useState(rule?.mapping?.memo ?? '');
  const canSave = !pending && !!keyword.trim() && !!category;

  return (
    <ModalOverlay
      onClose={pending ? undefined : onClose}
      className="fixed inset-0 z-[9999] flex items-start justify-center overflow-y-auto bg-slate-900/45 p-4 backdrop-blur-[5px]"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="my-auto w-full min-w-0 max-w-md overflow-hidden rounded-[20px] bg-white tracking-tight text-slate-800 shadow-xl"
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
          className="flex max-h-[calc(100dvh-2rem)] flex-col"
          onSubmit={event => {
            event.preventDefault();
            if (!canSave) return;
            void onSave({
              merchantKeyword: keyword.trim(),
              matchType,
              mapping: { merchant: merchant.trim(), category, memo: memo.trim() },
            });
          }}
        >
          <div className="winter-dialog-header flex shrink-0 items-center gap-2 py-3 pl-5 pr-3">
            <h2 className="text-xl font-bold">{title}</h2>
            <span className="winter-dialog-ornaments" aria-hidden />
            <button type="button" className="winter-dialog-icon rounded-lg" aria-label="닫기" autoFocus disabled={pending} onClick={onClose}>
              <X aria-hidden size={22} />
            </button>
          </div>

          <div className="min-h-0 overflow-y-auto overscroll-contain px-4 sm:px-5">
            {readWarning}
            <fieldset disabled={pending} className="min-w-0 pt-5">
              <label className="block">
                <span className="flex flex-wrap items-center justify-between gap-x-2 font-semibold">
                  매칭 키워드
                  <span className="text-[13px] font-normal text-slate-500">여러 개는 쉼표로 구분</span>
                </span>
                <span className="mt-2 flex h-12 items-center gap-2 rounded-xl border border-slate-200 px-3 focus-within:border-emerald-700">
                  <Search aria-hidden size={18} className="shrink-0 text-slate-500" />
                  <input
                    aria-label="매칭 키워드"
                    value={keyword}
                    onChange={event => setKeyword(event.target.value)}
                    placeholder="예: 스타벅스, 효성에프엠에스"
                    className="h-full min-w-0 flex-1 bg-transparent font-medium outline-none placeholder:text-sm placeholder:font-normal"
                  />
                </span>
              </label>
              <div
                role="group"
                aria-label="매칭 방식"
                data-pwa-draft-value={matchType}
                className="mt-2.5 grid grid-cols-4 rounded-xl bg-slate-100 p-1"
              >
                {(['contains', 'exact', 'startsWith', 'endsWith'] as const).map(type => (
                  <button
                    type="button"
                    key={type}
                    aria-pressed={type === matchType}
                    onClick={() => setMatchType(type)}
                    className="min-h-11 rounded-lg text-[15px] font-medium text-slate-600 aria-pressed:bg-white aria-pressed:font-bold aria-pressed:text-emerald-800 aria-pressed:shadow-sm"
                  >
                    {MATCH_TYPE_LABELS[type]}
                  </button>
                ))}
              </div>
              <p className="mt-2 text-[13px] text-slate-500" aria-live="polite">{MATCH_TYPE_DESCRIPTIONS[matchType]} 적용합니다.</p>

              <fieldset className="mt-5 min-w-0">
                <legend className="mb-2 font-semibold">카테고리</legend>
                <CategorySelector tone="emerald" value={category} onChange={setCategory} />
              </fieldset>

              <div className="mt-5 divide-y divide-slate-100 border-t border-slate-100">
                <label className="flex items-center gap-2 focus-within:text-emerald-800">
                  <Store aria-hidden size={17} className="shrink-0 text-slate-500" />
                  <span className="w-16 shrink-0 text-[15px] font-medium">가맹점명</span>
                  <input
                    aria-label="표시할 가맹점명 (선택)"
                    value={merchant}
                    onChange={event => setMerchant(event.target.value)}
                    placeholder="비워두면 원본 가맹점명 유지"
                    className="h-14 min-w-0 flex-1 bg-transparent outline-none placeholder:text-[13px] placeholder:text-slate-500"
                  />
                </label>
                <label className="flex items-center gap-2 focus-within:text-emerald-800">
                  <NotebookPen aria-hidden size={17} className="shrink-0 text-slate-500" />
                  <span className="w-16 shrink-0 text-[15px] font-medium">메모</span>
                  <input
                    aria-label="메모 (선택)"
                    value={memo}
                    onChange={event => setMemo(event.target.value)}
                    placeholder="자동으로 추가될 메모"
                    className="h-14 min-w-0 flex-1 bg-transparent outline-none placeholder:text-[13px] placeholder:text-slate-500"
                  />
                </label>
              </div>
            </fieldset>
          </div>

          <div className="shrink-0 border-t border-slate-100 p-4">
            {error && <p role="alert" className="mb-3 break-words text-sm text-red-700">{error}</p>}
            <div className="grid grid-cols-2 gap-2 font-semibold">
              <button type="button" disabled={pending} onClick={onClose} className="h-12 rounded-xl bg-slate-100 text-slate-700">취소</button>
              <button type="submit" disabled={!canSave} className="winter-dialog-primary flex h-12 items-center justify-center gap-1.5 rounded-xl text-white disabled:bg-slate-300">
                <Check aria-hidden size={18} />
                {pending ? '저장 중…' : rule ? '저장' : '추가'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </ModalOverlay>
  );
}
