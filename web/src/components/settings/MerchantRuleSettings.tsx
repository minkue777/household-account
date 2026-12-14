'use client';

import { useState, useEffect, useRef } from 'react';
import { useSettingsMutation } from './useSettingsMutation';
import ExpenseCategoryBadge from '@/components/expense/ExpenseCategoryBadge';
import MerchantRuleEditor from './MerchantRuleEditor';
import SettingsSectionButton from './SettingsSectionButton';
import { useSettingsSectionExpansion } from './useSettingsSectionExpansion';
import { useCategoryContext } from '@/contexts/CategoryContext';
import {
  MerchantRule,
  type CreateMerchantRuleInput,
  subscribeToRules,
  updateMerchantRuleV2,
  deleteMerchantRule,
  addMerchantRuleV2,
  MATCH_TYPE_LABELS,
} from '@/lib/merchantRuleService';
import { useHousehold } from '@/contexts/HouseholdContext';
import ConfirmDialog from '@/components/common/ConfirmDialog';
import { Building2, Edit2, Plus, Trash2 } from 'lucide-react';

export default function MerchantRuleSettings() {
  const { householdKey } = useHousehold();
  return <MerchantRules key={householdKey} householdKey={householdKey} />;
}

function MerchantRules({ householdKey }: { householdKey: string | null }) {
  const mutation = useSettingsMutation(householdKey);
  const [readError, setReadError] = useState(false);
  const [readEpoch, setReadEpoch] = useState(0);
  const { getCategoryLabel } = useCategoryContext();

  // 섹션 펼침/접힘 상태
  const [isRulesOpen, setIsRulesOpen] = useSettingsSectionExpansion();

  // 가맹점 규칙 상태
  const [merchantRules, setMerchantRules] = useState<MerchantRule[]>([]);
  const [rulesLoading, setRulesLoading] = useState(true);
  const [editor, setEditor] = useState<MerchantRule | 'new' | null>(null);
  const [pendingDeleteRule, setPendingDeleteRule] = useState<MerchantRule | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);

  // 가맹점 규칙 구독
  useEffect(() => {
    if (!householdKey) {
      setMerchantRules([]);
      setRulesLoading(false);
      return undefined;
    }
    const householdId = householdKey;
    setRulesLoading(true);
    setReadError(false);

    const unsubscribeRules = subscribeToRules(householdId, (rules) => {
      setMerchantRules(rules);
      setRulesLoading(false);
      setReadError(false);
    }, () => { setReadError(true); setRulesLoading(false); });

    return () => {
      unsubscribeRules();
    };
  }, [householdKey, readEpoch]);

  const openEditor = (button: HTMLButtonElement, rule: MerchantRule | 'new') => {
    trigger.current = button;
    mutation.clearError();
    setEditor(rule);
  };

  const closeEditor = () => {
    mutation.clearError();
    setEditor(null);
    trigger.current?.focus({ preventScroll: true });
  };

  const handleSaveRule = async (input: CreateMerchantRuleInput) => {
    if (!householdKey || !editor) return;
    await mutation.run(async () => {
      if (editor !== 'new') {
        await updateMerchantRuleV2(editor.id, input, editor.version ?? 1);
      } else {
        const id = await addMerchantRuleV2(householdKey, input);
        if (!id) throw new Error('이미 등록된 규칙입니다.');
      }
    }, closeEditor);
  };

  const handleDeleteRule = async () => {
    if (!pendingDeleteRule) return;

    await mutation.run(() => deleteMerchantRule(pendingDeleteRule.id, pendingDeleteRule.version ?? 1),
      () => setPendingDeleteRule(null));
  };

  const readWarning = readError && (
    <p role="alert" className="p-3 text-sm text-red-600">
      규칙을 불러오지 못했습니다. <button type="button" className="underline" onClick={() => setReadEpoch(value => value + 1)}>다시 시도</button>
    </p>
  );

  return (
    <div>
      <SettingsSectionButton
        icon={Building2}
        title="가맹점 규칙"
        summary={rulesLoading ? '로딩중...' : readError ? '조회 실패' : `${merchantRules.length}개`}
        expanded={isRulesOpen}
        onClick={() => setIsRulesOpen(!isRulesOpen)}
      />

      {isRulesOpen && (
        <div className="border-t border-slate-100">
          {editor ? (
            <MerchantRuleEditor
              rule={editor === 'new' ? undefined : editor}
              pending={mutation.pending}
              error={mutation.error}
              readWarning={readWarning}
              onSave={handleSaveRule}
              onClose={closeEditor}
            />
          ) : readWarning}
          <fieldset disabled={mutation.pending && !editor} className="min-w-0">
            {rulesLoading ? (
              <div className="p-8 text-center text-slate-400">로딩중...</div>
            ) : merchantRules.length === 0 && !readError ? (
              <div className="p-8 text-center text-slate-400">
                저장된 가맹점 규칙이 없습니다.
              </div>
            ) : (
              <div className="divide-y divide-slate-100">
                {[...merchantRules].sort((left, right) => (right.priority ?? 0) - (left.priority ?? 0)).map((rule) => (
                  <div key={rule.id} className="p-4">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-3 min-w-0 flex-1">
                        <ExpenseCategoryBadge category={rule.mapping?.category || rule.category || 'etc'} />
                        <div className="min-w-0 flex-1">
                          <div className="font-medium text-slate-800 flex items-center gap-2">
                            <span className="text-xs px-2 py-0.5 rounded bg-slate-100 text-slate-600 flex-shrink-0">
                              {MATCH_TYPE_LABELS[rule.matchType] || '포함'}
                            </span>
                            <span className="truncate">{rule.merchantKeyword}</span>
                          </div>
                          <div className="text-sm text-slate-500 truncate">
                            → {rule.mapping?.merchant ? (
                              <span className="text-green-600">{rule.mapping.merchant}</span>
                            ) : (
                              <span className="text-slate-400">원본 유지</span>
                            )}
                            {' · '}
                            {getCategoryLabel(rule.mapping?.category || rule.category || 'etc')}
                            {rule.mapping?.memo && (
                              <span className="text-slate-400"> · 메모: {rule.mapping.memo}</span>
                            )}
                          </div>
                        </div>
                      </div>
                      <div className="flex items-center gap-2 flex-shrink-0">
                        <button
                          onClick={event => openEditor(event.currentTarget, rule)}
                          className="p-2 text-slate-400 hover:text-slate-600 hover:bg-slate-100 rounded-lg transition-colors"
                          aria-label={`${rule.merchantKeyword} 규칙 수정`}
                          title="수정"
                        >
                          <Edit2 className="h-5 w-5" />
                        </button>
                        <button
                          onClick={() => { mutation.clearError(); setPendingDeleteRule(rule); }}
                          className="p-2 text-slate-400 hover:text-red-500 hover:bg-red-50 rounded-lg transition-colors"
                          aria-label={`${rule.merchantKeyword} 규칙 삭제`}
                          title="삭제"
                        >
                          <Trash2 className="h-5 w-5" />
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}

            <button
              type="button"
              onClick={event => openEditor(event.currentTarget, 'new')}
              className="flex w-full items-center justify-center gap-2 border-t border-slate-200 p-4 font-semibold text-[#126047] hover:bg-emerald-50"
            >
              <Plus aria-hidden size={19} />
              새 규칙 추가
            </button>
          </fieldset>
        </div>
      )}

      <ConfirmDialog
        isOpen={!!pendingDeleteRule}
        title="가맹점 규칙 삭제"
        message={
          pendingDeleteRule
            ? `"${pendingDeleteRule.merchantKeyword}" 규칙을 삭제하시겠습니까?`
            : ''
        }
        confirmLabel="삭제"
        cancelLabel="취소"
        variant="danger"
        pending={mutation.pending}
        error={mutation.error}
        onConfirm={() => {
          void handleDeleteRule();
        }}
        onCancel={() => setPendingDeleteRule(null)}
      />
    </div>
  );
}
