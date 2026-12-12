'use client';

import { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import CategoryBadge from './CategoryBadge';
import { CATEGORY_COLOR_OPTIONS, categoryAccent } from '@/features/category-budget/categoryPalette';

interface ColorPickerProps {
  label: string;
  value: string;
  onChange: (color: string) => void;
}

export default function ColorPicker({ label, value, onChange }: ColorPickerProps) {
  const [isOpen, setIsOpen] = useState(false);

  return (
    <div data-pwa-draft-value={value} className="relative">
      <button
        type="button"
        aria-label="카테고리 색상 선택"
        aria-expanded={isOpen}
        onClick={() => setIsOpen(!isOpen)}
        className="flex h-11 items-center gap-1 rounded-lg border border-slate-200 px-1.5 hover:border-slate-300"
      >
        <CategoryBadge label={label.trim() || '예시'} color={categoryAccent(value)} />
        <ChevronDown aria-hidden size={15} className="text-slate-500" />
      </button>

      {isOpen && (
        <>
          {/* 배경 오버레이 */}
          <div
            className="fixed inset-0 z-10"
            onClick={() => setIsOpen(false)}
          />
          {/* 색상 팔레트 */}
          <div className="absolute top-full left-0 mt-2 p-4 bg-white rounded-xl shadow-lg border border-slate-200 z-20 w-60">
            <div className="grid grid-cols-4 gap-2">
              {CATEGORY_COLOR_OPTIONS.map(({ value: color, label, accent }) => (
                <button
                  key={color}
                  type="button"
                  aria-label={label}
                  aria-pressed={value === color}
                  title={label}
                  onClick={() => {
                    onChange(color);
                    setIsOpen(false);
                  }}
                  className={`w-11 h-11 rounded-lg flex-shrink-0 transition-transform hover:scale-110 ${
                    value === color ? 'ring-2 ring-blue-500 ring-offset-2' : ''
                  }`}
                  style={{ backgroundColor: accent ?? color }}
                />
              ))}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
