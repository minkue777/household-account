'use client';

import SettingsSectionButton from './SettingsSectionButton';
import { useSettingsSectionExpansion } from './useSettingsSectionExpansion';
import { useTheme, THEMES } from '@/contexts/ThemeContext';
import { Palette } from 'lucide-react';

export default function ThemeSettings() {
  const { theme, setTheme, themeConfig } = useTheme();

  // 섹션 펼침/접힘 상태
  const [isThemeOpen, setIsThemeOpen] = useSettingsSectionExpansion();

  return (
    <div>
      <SettingsSectionButton
        icon={Palette}
        title="테마"
        summary={themeConfig.label}
        expanded={isThemeOpen}
        onClick={() => setIsThemeOpen(!isThemeOpen)}
      />

      {isThemeOpen && (
        <div className="border-t border-slate-100 p-4">
          <div className="grid grid-cols-2 gap-3">
            {THEMES.map((t) => (
              <button
                key={t.key}
                onClick={() => setTheme(t.key)}
                className={`p-3 rounded-xl border-2 text-left transition-all ${
                  theme === t.key
                    ? 'border-blue-500 ring-2 ring-blue-200'
                    : 'border-slate-200 hover:border-slate-300'
                }`}
              >
                <div
                  className="w-full h-12 rounded-lg mb-2"
                  style={{ background: t.preview }}
                />
                <div className="font-medium text-slate-800 text-sm">{t.label}</div>
                <div className="text-xs text-slate-500">{t.description}</div>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
