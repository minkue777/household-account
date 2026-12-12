'use client';

import { useState } from 'react';
import { CATEGORY_COLOR_OPTIONS, categoryAccent } from '@/features/category-budget/categoryPalette';

interface ColorPickerProps {
  value: string;
  onChange: (color: string) => void;
}

export default function ColorPicker({ value, onChange }: ColorPickerProps) {
  const [isOpen, setIsOpen] = useState(false);

  return (
    <div data-pwa-draft-value={value} className="relative">
      <button
        type="button"
        aria-label="카테고리 색상 선택"
        aria-expanded={isOpen}
        onClick={() => setIsOpen(!isOpen)}
        className="w-10 h-10 rounded-lg border-2 border-slate-200 hover:border-slate-300 transition-colors flex items-center justify-center"
        style={{ backgroundColor: categoryAccent(value) }}
      >
        <svg
          className="w-4 h-4 text-white drop-shadow-md"
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M7 21a4 4 0 01-4-4V5a2 2 0 012-2h4a2 2 0 012 2v12a4 4 0 01-4 4zm0 0h12a2 2 0 002-2v-4a2 2 0 00-2-2h-2.343M11 7.343l1.657-1.657a2 2 0 012.828 0l2.829 2.829a2 2 0 010 2.828l-8.486 8.485M7 17h.01"
          />
        </svg>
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
