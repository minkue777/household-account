'use client';

import { useRef, useState } from 'react';
import { Check, ChevronDown, X } from 'lucide-react';
import CategoryBadge from './CategoryBadge';
import ModalOverlay from './ModalOverlay';
import { useCategoryContext } from '@/contexts/CategoryContext';
import {
  CATEGORY_COLOR_OPTIONS, categoryBadgeStyle, selectedCategoryColor,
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
  const close = () => {
    setIsOpen(false);
    trigger.current?.focus({ preventScroll: true });
  };

  const swatch = (option: typeof CATEGORY_COLOR_OPTIONS[number]) => {
    const { badge, label, value } = option;
    const dot = option.accent ?? value;
    const checked = selected === badge;
    return (
      <button
        key={value}
        type="button"
        aria-label={label}
        aria-pressed={checked}
        onClick={() => {
          if (!checked) onChange(selectedCategoryColor(option));
          close();
        }}
        className="relative grid aspect-square min-h-11 w-full place-items-center rounded-lg text-white focus-visible:outline-offset-2"
        style={{ backgroundColor: badge }}
      >
        <span
          aria-hidden="true"
          className={`absolute bottom-1 right-1 h-2 w-2 rounded-full ${dot !== badge ? 'ring-1 ring-white/80' : ''}`}
          style={{ backgroundColor: dot }}
        />
        {checked && <Check aria-hidden size={22} strokeWidth={3} />}
      </button>
    );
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
        <ModalOverlay onClose={close} className="fixed inset-0 z-[9999] flex items-center justify-center bg-slate-900/30 p-2 backdrop-blur-sm">
          <div
            role="dialog"
            aria-modal="true"
            aria-label="카테고리 색상"
            onKeyDown={event => { if (event.key === 'Escape') close(); }}
            className="max-h-[90dvh] w-full max-w-[22rem] overflow-y-auto rounded-2xl bg-white px-4 pb-4 pt-2 shadow-xl"
          >
            <div className="mb-2 flex items-center gap-3">
              <h3 className="ml-1 mr-auto text-lg font-bold text-slate-900">카테고리 색상</h3>
              <button type="button" autoFocus aria-label="색상 선택 닫기" onClick={close} className="-mr-2 grid h-11 w-11 place-items-center text-slate-500">
                <X size={20} />
              </button>
            </div>
            <div className="grid grid-cols-5 gap-2">
              {CATEGORY_COLOR_OPTIONS.map(swatch)}
            </div>
          </div>
        </ModalOverlay>
      )}
    </div>
  );
}
