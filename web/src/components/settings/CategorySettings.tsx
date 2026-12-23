'use client';

import { useCallback, useRef, useState } from 'react';
import { useCategoryContext } from '@/contexts/CategoryContext';
import { parseNonNegativeInteger } from '@/lib/utils/decimalInput';
import type { CategoryDocument } from '@/types/category';
import CategoryBadge from '@/components/common/CategoryBadge';
import ColorPicker from '@/components/common/ColorPicker';
import ConfirmDialog from '@/components/common/ConfirmDialog';
import { CATEGORY_COLOR_OPTIONS } from '@/features/category-budget/categoryPalette';
import { useHousehold } from '@/contexts/HouseholdContext';
import { useAppDialog } from '@/contexts/AppDialogContext';
import { Check, Edit2, Plus, Star, Tags, Trash2 } from 'lucide-react';
import { useCategoryReorder } from './useCategoryReorder';
import SettingsSectionButton from './SettingsSectionButton';
import { useSettingsSectionExpansion } from './useSettingsSectionExpansion';

type CategoryMutation = 'add' | 'edit' | 'delete' | 'default' | 'reorder';
const initialColor = CATEGORY_COLOR_OPTIONS[0].value;

export default function CategorySettings() {
  const { household } = useHousehold();
  return <CategorySettingsEditor key={household?.id} />;
}

function CategorySettingsEditor() {
  const { showAlert } = useAppDialog();
  const {
    activeCategories: categories,
    addCategory,
    updateCategory,
    deleteCategory,
    reorderCategories,
    setDefaultCategory,
    catalogVersion,
    defaultCategoryKey: defaultCategory,
    serverSnapshotReady,
    readError,
    retryCategoryRead,
  } = useCategoryContext();

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingVersion, setEditingVersion] = useState(1);
  const [showAddForm, setShowAddForm] = useState(false);
  const [pendingDeleteCategory, setPendingDeleteCategory] = useState<CategoryDocument | null>(null);

  // 섹션 펼침/접힘 상태
  const [isCategoryOpen, setIsCategoryOpen] = useSettingsSectionExpansion();

  // 새 카테고리 폼 상태
  const [newLabel, setNewLabel] = useState('');
  const [newColor, setNewColor] = useState(initialColor);
  const [newBudget, setNewBudget] = useState('');

  // 편집 폼 상태
  const [editLabel, setEditLabel] = useState('');
  const [editColor, setEditColor] = useState('');
  const [editBudget, setEditBudget] = useState('');
  const mutationInFlightRef = useRef(false);
  const [pendingMutation, setPendingMutation] = useState<CategoryMutation | null>(null);
  const [completedMutationVersion, setCompletedMutationVersion] = useState<number | null>(null);
  const isCatalogReady = serverSnapshotReady && catalogVersion !== null
    && (completedMutationVersion === null || catalogVersion >= completedMutationVersion);
  const isMutating = pendingMutation !== null || !isCatalogReady;

  const runMutation = useCallback(async (
    mutation: CategoryMutation,
    operation: () => Promise<number>,
    failureMessage: string
  ): Promise<boolean> => {
    if (mutationInFlightRef.current || !isCatalogReady) return false;

    mutationInFlightRef.current = true;
    setPendingMutation(mutation);
    try {
      const confirmedVersion = await operation();
      setCompletedMutationVersion(confirmedVersion);
      return true;
    } catch (error) {
      console.error(`${failureMessage}:`, error);
      void showAlert(failureMessage, '카테고리 변경 실패');
      return false;
    } finally {
      mutationInFlightRef.current = false;
      setPendingMutation(null);
    }
  }, [showAlert, isCatalogReady]);

  const handleAddCategory = async () => {
    const label = newLabel.trim();
    if (!label || mutationInFlightRef.current) return;

    const budget = parseNonNegativeInteger(newBudget);
    if (newBudget && budget === null) return;
    const completed = await runMutation(
      'add',
      () => addCategory(label, newColor, budget),
      '카테고리를 추가하지 못했습니다. 다시 시도해 주세요.'
    );
    if (!completed) return;

    // 폼 초기화
    setNewLabel('');
    setNewColor(initialColor);
    setNewBudget('');
    setShowAddForm(false);
  };

  const handleStartEdit = (category: CategoryDocument) => {
    if (mutationInFlightRef.current) return;
    setEditingId(category.id);
    setEditingVersion(category.aggregateVersion ?? 1);
    setEditLabel(category.label);
    setEditColor(category.color);
    setEditBudget(category.budget?.toString() || '');
  };

  const handleSaveEdit = async () => {
    const categoryId = editingId;
    const label = editLabel.trim();
    if (!categoryId || !label || mutationInFlightRef.current) return;

    const budget = parseNonNegativeInteger(editBudget);
    if (editBudget && budget === null) return;
    const completed = await runMutation(
      'edit',
      () => updateCategory(categoryId, {
        label,
        color: editColor,
        budget,
      }, editingVersion),
      '카테고리를 수정하지 못했습니다. 다시 시도해 주세요.'
    );
    if (!completed) return;

    setEditingId(null);
  };

  const handleCancelEdit = () => {
    if (mutationInFlightRef.current) return;
    setEditingId(null);
    setEditLabel('');
    setEditColor('');
    setEditBudget('');
  };

  const handleDelete = async () => {
    const category = pendingDeleteCategory;
    if (!category || mutationInFlightRef.current) return;

    const completed = await runMutation(
      'delete',
      () => deleteCategory(category.id, category.aggregateVersion ?? 1),
      '카테고리를 삭제하지 못했습니다. 다시 시도해 주세요.'
    );
    if (!completed) return;
    setPendingDeleteCategory(null);
  };

  // 기본 카테고리 변경
  const handleDefaultCategoryChange = async (categoryKey: string) => {
    if (mutationInFlightRef.current || catalogVersion === null || categoryKey === defaultCategory) return;
    await runMutation(
      'default',
      () => setDefaultCategory(categoryKey, catalogVersion),
      '기본 카테고리를 변경하지 못했습니다. 다시 시도해 주세요.'
    );
  };

  const reorder = useCategoryReorder(
    categories,
    isMutating || catalogVersion === null || editingId !== null || !isCategoryOpen,
    async (reordered) => {
      if (catalogVersion === null) return;
      await runMutation(
        'reorder',
        () => reorderCategories(reordered, catalogVersion),
        '카테고리 순서를 변경하지 못했습니다. 다시 시도해 주세요.'
      );
    }
  );

  function categoryForm(mode: 'add' | 'edit') {
    const creating = mode === 'add';
    const label = creating ? newLabel : editLabel;
    const budgetInput = creating ? newBudget : editBudget;
    const invalidBudget = budgetInput !== '' && parseNonNegativeInteger(budgetInput) === null;
    const cancel = () => {
      if (mutationInFlightRef.current) return;
      if (!creating) return handleCancelEdit();
      setShowAddForm(false);
      setNewLabel('');
      setNewColor(initialColor);
      setNewBudget('');
    };

    return (
      <div className="space-y-4">
        <div className="flex items-center gap-3">
          <ColorPicker
            label={label}
            value={creating ? newColor : editColor}
            editingId={creating ? null : editingId}
            onChange={creating ? setNewColor : setEditColor}
          />
          <input
            type="text"
            aria-label="카테고리명"
            value={label}
            onChange={event => (creating ? setNewLabel : setEditLabel)(event.target.value)}
            placeholder="카테고리명"
            autoFocus={creating}
            className="h-11 min-w-0 flex-1 rounded-xl border border-slate-200 px-3 font-semibold text-slate-800 outline-none focus:border-emerald-700"
          />
        </div>
        <label className="block text-sm font-medium text-slate-700">
          월 예산 <span className="font-normal text-slate-500">(선택)</span>
          <span className="mt-2 flex h-12 items-center gap-2 rounded-xl border border-slate-200 px-3 focus-within:border-emerald-700">
            <input
              type="number"
              inputMode="numeric"
              aria-label="월 예산"
              value={budgetInput}
              aria-invalid={invalidBudget}
              onChange={event => (creating ? setNewBudget : setEditBudget)(event.target.value)}
              placeholder="예산 없음"
              className="min-w-0 flex-1 bg-transparent text-right text-base font-semibold tabular-nums outline-none placeholder:font-normal"
            />
            <span className="text-slate-600">원</span>
          </span>
        </label>
        {invalidBudget && <p role="alert" className="text-sm text-red-700">월 예산은 0원 이상의 정수로 입력해 주세요.</p>}
        <div className="grid grid-cols-2 gap-2 font-semibold">
          <button type="button" onClick={cancel} disabled={pendingMutation !== null} className="h-12 rounded-xl bg-slate-100 text-slate-700">
            취소
          </button>
          <button
            type="button"
            onClick={creating ? handleAddCategory : handleSaveEdit}
            disabled={isMutating || !label.trim() || invalidBudget}
            className="winter-dialog-primary flex h-12 items-center justify-center gap-1.5 rounded-xl text-white disabled:bg-slate-300"
          >
            <Check aria-hidden size={18} />
            {pendingMutation === mode ? '저장 중…' : creating ? '추가' : '저장'}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div>
      <SettingsSectionButton
        icon={Tags}
        title="카테고리"
        summary={`${categories.length}개`}
        expanded={isCategoryOpen}
        onClick={() => setIsCategoryOpen(!isCategoryOpen)}
      />

      {isCategoryOpen && (
        <div className="border-t border-slate-100">
          <p id="category-reorder-help" className="px-4 pt-3 text-xs text-slate-500">
            왼쪽 이름표를 위아래로 끌어 순서를 바꾸세요.
          </p>
          {readError != null && (
            <div role="alert" className="flex items-center justify-between gap-2 px-4 text-sm text-red-700">
              카테고리 정보를 불러오지 못했습니다.
              <button type="button" onClick={retryCategoryRead} className="min-h-11 shrink-0 font-semibold underline">다시 시도</button>
            </div>
          )}
          <div ref={reorder.listRef} data-testid="category-order-list" className="divide-y divide-slate-100">
            {categories.map((category) => (
              <div
                key={category.id}
                data-category-id={category.id}
                style={reorder.preview?.id === category.id
                  ? { transform: `translateY(${reorder.preview.offsetY}px)` }
                  : undefined}
                className={`relative p-4 ${
                  reorder.preview?.id === category.id
                    ? 'z-10 bg-white shadow-lg ring-2 ring-emerald-600'
                    : reorder.preview?.targetId === category.id
                      ? 'bg-emerald-50 ring-2 ring-inset ring-emerald-600'
                      : ''
                }`}
              >
                {editingId === category.id ? (
                  categoryForm('edit')
                ) : (
                  <div className="flex items-center justify-between">
                    <div className="min-w-0 flex-1 flex items-center gap-2">
                      <button
                        type="button"
                        aria-label={`${category.label} 순서 이동`}
                        aria-describedby="category-reorder-help"
                        disabled={isMutating || catalogVersion === null || editingId !== null}
                        onPointerDown={(event) => reorder.onPointerDown(event, category.id)}
                        onPointerMove={reorder.onPointerMove}
                        onPointerUp={reorder.onPointerUp}
                        onPointerCancel={reorder.cancel}
                        onLostPointerCapture={reorder.cancel}
                        onKeyDown={(event) => {
                          if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
                            event.preventDefault();
                            reorder.moveByKeyboard(category.id, event.key === 'ArrowUp' ? -1 : 1);
                          }
                        }}
                        className="grid h-11 w-11 shrink-0 touch-none select-none place-items-center rounded-lg cursor-grab active:cursor-grabbing disabled:opacity-50"
                      >
                        <CategoryBadge label={category.label} color={category.color} />
                      </button>
                      <div className="min-w-0">
                        <div className="font-medium text-slate-800 flex flex-wrap items-center gap-2 break-all">
                          {category.label}
                          {defaultCategory === category.key && (
                            <span className="text-xs px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-800">
                              기본
                            </span>
                          )}
                        </div>
                        <div className="text-sm text-slate-500">
                          {category.budget
                            ? `월 예산: ${category.budget.toLocaleString()}원`
                            : '예산 미설정'}
                        </div>
                      </div>
                    </div>
                    <div className="shrink-0 flex items-center gap-1">
                      {/* 기본 카테고리 설정 버튼 */}
                      <button
                        onClick={() => {
                          void handleDefaultCategoryChange(category.key);
                        }}
                        disabled={isMutating || catalogVersion === null}
                        className={`p-2 rounded-lg transition-colors ${
                          defaultCategory === category.key
                            ? 'text-emerald-700 bg-emerald-50'
                            : 'text-slate-400 hover:text-emerald-700 hover:bg-emerald-50'
                        }`}
                        title="기본 카테고리로 설정"
                      >
                        <Star
                          className="h-5 w-5"
                          fill={defaultCategory === category.key ? 'currentColor' : 'none'}
                        />
                      </button>
                      <button
                        onClick={() => handleStartEdit(category)}
                        disabled={isMutating}
                        className="p-2 text-slate-400 hover:text-slate-600 hover:bg-slate-100 rounded-lg transition-colors"
                        aria-label={`${category.label} 수정`}
                        title="수정"
                      >
                        <Edit2 className="h-5 w-5" />
                      </button>
                      <button
                        onClick={() => {
                          if (!mutationInFlightRef.current) setPendingDeleteCategory(category);
                        }}
                        disabled={isMutating}
                        className="p-2 text-slate-400 hover:text-red-500 hover:bg-red-50 rounded-lg transition-colors"
                        aria-label={`${category.label} 삭제`}
                        title="삭제"
                      >
                        <Trash2 className="h-5 w-5" />
                      </button>
                    </div>
                  </div>
                )}
              </div>
            ))}
          </div>

          {/* 새 카테고리 추가 */}
          {showAddForm ? (
            <div className="border-t border-slate-100 p-4">{categoryForm('add')}</div>
          ) : (
            <button
              onClick={() => {
                if (!mutationInFlightRef.current) setShowAddForm(true);
              }}
              disabled={isMutating}
              className="flex w-full items-center justify-center gap-2 border-t border-slate-100 p-4 font-semibold text-emerald-800 hover:bg-emerald-50"
            >
              <Plus className="h-5 w-5" />
              새 카테고리 추가
            </button>
          )}
        </div>
      )}

      <ConfirmDialog
        isOpen={!!pendingDeleteCategory}
        title="카테고리 삭제"
        message={
          pendingDeleteCategory
            ? `"${pendingDeleteCategory.label}" 카테고리를 삭제하시겠습니까? 기존 지출 데이터는 유지되며 "알 수 없음"으로 표시됩니다.`
            : ''
        }
        confirmLabel="삭제"
        cancelLabel="취소"
        variant="danger"
        pending={pendingMutation === 'delete'}
        onConfirm={() => {
          void handleDelete();
        }}
        onCancel={() => setPendingDeleteCategory(null)}
      />
    </div>
  );
}
