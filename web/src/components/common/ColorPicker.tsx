'use client';

import { useRef, useState } from 'react';
import { Check, ChevronDown, X } from 'lucide-react';
import CategoryBadge from './CategoryBadge';
import ModalOverlay from './ModalOverlay';
import { useCategoryContext } from '@/contexts/CategoryContext';
import {
  CATEGORY_COLOR_OPTIONS, PREVIOUS_CATEGORY_COLORS, categoryBadgeStyle, selectedCategoryColor,
} from '@/features/category-budget/categoryPalette';

interface ColorPickerProps {
  label: string;
  value: string;
  onChange: (color: string) => void;
}

export default function ColorPicker({ label, value, onChange }: ColorPickerProps) {
  const [isOpen, setIsOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const { activeCategories } = useCategoryContext();
  const name = label.trim() || '예시';
  const selected = categoryBadgeStyle(value, name, activeCategories).backgroundColor;
  const previous = PREVIOUS_CATEGORY_COLORS.find(option => option.badge === selected);
  const options = previous ? [...CATEGORY_COLOR_OPTIONS, previous] : CATEGORY_COLOR_OPTIONS;
  const close = () => {
    setIsOpen(false);
    trigger.current?.focus({ preventScroll: true });
  };

  return (
    <div data-pwa-draft-value={value} className="relative">
      <button
        ref={trigger}
        type="button"
        aria-label="카테고리 색상 선택"
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        onClick={() => setIsOpen(!isOpen)}
        className="flex h-11 items-center gap-1 rounded-lg border border-slate-200 px-1.5 hover:border-slate-300"
      >
        <CategoryBadge label={name} color={value} />
        <ChevronDown aria-hidden size={15} className="text-slate-500" />
      </button>

      {isOpen && (
        <ModalOverlay onClose={close} className="fixed inset-0 z-[9999] flex items-center justify-center bg-slate-900/30 p-3 backdrop-blur-sm">
          <div
            role="dialog"
            aria-modal="true"
            aria-label="카테고리 색상"
            onKeyDown={event => { if (event.key === 'Escape') close(); }}
            className="max-h-[90dvh] w-full max-w-sm overflow-y-auto rounded-2xl bg-white px-4 pb-5 pt-3 shadow-xl"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-bold text-slate-900">카테고리 색상</h3>
              <button type="button" autoFocus aria-label="색상 선택 닫기" onClick={close} className="-mr-2 grid h-11 w-11 place-items-center text-slate-500">
                <X size={20} />
              </button>
            </div>
            <p className="mb-4 text-xs text-slate-600">작은 점은 달력과 차트에 표시되는 색입니다.</p>
            <div className="grid grid-cols-3 gap-2">
              {options.map(option => {
                const { badge, label, accent, value: color } = option;
                const checked = selected === badge;
                return (
                  <button
                    key={color}
                    type="button"
                    aria-label={label}
                    aria-pressed={checked}
                    onClick={() => {
                      if (!checked) onChange(selectedCategoryColor(option));
                      close();
                    }}
                    className="relative flex min-h-11 items-center justify-center gap-1.5 rounded-lg px-1 py-2 text-[13px] font-semibold leading-tight tracking-tight text-white aria-pressed:ring-2 aria-pressed:ring-slate-800 aria-pressed:ring-offset-2"
                    style={{ backgroundColor: badge }}
                  >
                    <span aria-hidden className="h-2.5 w-2.5 shrink-0 rounded-full ring-1 ring-white/80" style={{ backgroundColor: accent ?? color }} />
                    <span className="break-keep">{label}</span>
                    {checked && <Check aria-hidden size={16} strokeWidth={3} className="absolute -right-1 -top-1 rounded-full bg-slate-800 p-0.5" />}
                  </button>
                );
              })}
            </div>
          </div>
        </ModalOverlay>
      )}
    </div>
  );
}
