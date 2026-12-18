'use client';

import { useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, Snowflake } from 'lucide-react';
import type { LedgerDay } from '@/features/ledger/domain/ledgerDays';
import { useCategoryContext } from '@/contexts/CategoryContext';
import ModalOverlay from './common/ModalOverlay';
import { getTodayLocalDate, getSeoulCalendarParts } from '@/lib/utils/date';
import { getLedgerPrimaryText } from '@/lib/utils/ledgerDisplay';

interface CalendarProps {
  year: number;
  month: number;
  ledgerDays: ReadonlyMap<string, LedgerDay>;
  onDateClick: (date: string) => void;
  selectedDate: string | null;
  onPrevMonth?: () => void;
  onNextMonth?: () => void;
  isLoading?: boolean;
  onYearMonthChange?: (year: number, month: number) => void;
}

const DAYS_OF_WEEK = ['일', '월', '화', '수', '목', '금', '토'];
const DAY_COLORS = [
  'text-red-500',    // 일요일
  'text-slate-700',  // 월
  'text-slate-700',  // 화
  'text-slate-700',  // 수
  'text-slate-700',  // 목
  'text-slate-700',  // 금
  'text-blue-500',   // 토요일
];

const MONTHS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];

export default function Calendar({
  year,
  month,
  ledgerDays,
  onDateClick,
  selectedDate,
  onPrevMonth,
  onNextMonth,
  isLoading,
  onYearMonthChange,
}: CalendarProps) {
  const { getCategoryColor } = useCategoryContext();
  const [showYearMonthPicker, setShowYearMonthPicker] = useState(false);
  const [pickerYear, setPickerYear] = useState(year);

  // 해당 월의 일수와 시작 요일 계산
  const dates = useMemo(() => {
    const firstDay = new Date(year, month - 1, 1);
    const lastDay = new Date(year, month, 0);
    const daysInMonth = lastDay.getDate();
    const startDay = firstDay.getDay();

    const prefix = `${year}-${String(month).padStart(2, '0')}-`;
    return Array.from({ length: startDay + daysInMonth }, (_, index) => {
      const day = index - startDay + 1;
      return day < 1 ? null : { day, dateStr: prefix + String(day).padStart(2, '0') };
    });
  }, [year, month]);
  const today = getTodayLocalDate();

  // 년/월 선택 핸들러
  const handleYearMonthSelect = (selectedMonth: number) => {
    if (onYearMonthChange) {
      onYearMonthChange(pickerYear, selectedMonth);
    } else {
      // onYearMonthChange가 없으면 기존 방식으로 월 이동
      const monthDiff = (pickerYear - year) * 12 + (selectedMonth - month);
      if (monthDiff > 0) {
        for (let i = 0; i < monthDiff; i++) {
          onNextMonth?.();
        }
      } else if (monthDiff < 0) {
        for (let i = 0; i < Math.abs(monthDiff); i++) {
          onPrevMonth?.();
        }
      }
    }
    setShowYearMonthPicker(false);
  };

  return (
    <div className="calendar-glass overflow-hidden" aria-busy={isLoading}>
      {/* 월 선택 헤더 */}
      {onPrevMonth && onNextMonth && (
        <div className="winter-month flex items-center justify-between">
          <Snowflake aria-hidden="true" className="h-[18px] w-[18px] text-amber-200" strokeWidth={1.5} />
          <div className="flex items-center gap-2">
            <button
              onClick={onPrevMonth}
              className="p-1.5 hover:bg-white/10 rounded-lg transition-colors"
              aria-label="이전 달"
            >
              <ChevronLeft className="h-5 w-5 text-amber-100" />
            </button>
            <button
              onClick={() => {
                setPickerYear(year);
                setShowYearMonthPicker(true);
              }}
              className="text-lg font-bold tracking-tight min-w-[120px] text-center hover:bg-white/10 rounded-lg px-2 py-1 transition-colors"
            >
              {year}년 {month}월
            </button>
            <button
              onClick={onNextMonth}
              className="p-1.5 hover:bg-white/10 rounded-lg transition-colors"
              aria-label="다음 달"
            >
              <ChevronRight className="h-5 w-5 text-amber-100" />
            </button>
          </div>
          <Snowflake aria-hidden="true" className="h-[18px] w-[18px] rotate-[17deg] text-amber-200" strokeWidth={1.5} />
        </div>
      )}

      {/* 년/월 선택 모달 */}
      {showYearMonthPicker && (
        <ModalOverlay onClose={() => setShowYearMonthPicker(false)}>
          <div
            role="dialog"
            aria-modal="true"
            aria-label="연월 선택"
            className="my-auto w-full max-w-xs overflow-hidden rounded-2xl bg-white shadow-xl"
            onKeyDown={event => { if (event.key === 'Escape') setShowYearMonthPicker(false); }}
          >
            <div className="winter-dialog-header flex items-center justify-between p-2">
              <button
                onClick={() => setPickerYear(pickerYear - 1)}
                className="winter-dialog-icon rounded-lg"
                aria-label="이전 해"
              >
                <ChevronLeft className="h-5 w-5" />
              </button>
              <span aria-live="polite" className="text-lg font-semibold">{pickerYear}년</span>
              <button
                onClick={() => setPickerYear(pickerYear + 1)}
                className="winter-dialog-icon rounded-lg"
                aria-label="다음 해"
              >
                <ChevronRight className="h-5 w-5" />
              </button>
            </div>

            {/* 월 선택 그리드 */}
            <div className="grid grid-cols-4 gap-2 p-4">
              {MONTHS.map((m) => (
                <button
                  key={m}
                  onClick={() => handleYearMonthSelect(m)}
                  aria-pressed={pickerYear === year && m === month}
                  autoFocus={m === month}
                  className={`min-h-11 rounded-xl text-[15px] font-semibold ${
                    pickerYear === year && m === month
                      ? 'winter-dialog-primary text-white'
                      : 'bg-slate-50 text-slate-700 hover:bg-emerald-50'
                  }`}
                >
                  {m}월
                </button>
              ))}
            </div>

            {/* 오늘로 이동 버튼 */}
            <button
              onClick={() => {
                const today = getSeoulCalendarParts();
                if (onYearMonthChange) {
                  onYearMonthChange(today.year, today.month);
                }
                setShowYearMonthPicker(false);
              }}
              className="min-h-12 w-full border-t border-slate-200 text-sm font-semibold text-emerald-800 hover:bg-emerald-50"
            >
              오늘로 이동
            </button>
          </div>
        </ModalOverlay>
      )}

      {/* 요일 헤더 */}
      <div className="grid grid-cols-7 border-y border-slate-200/50">
        {DAYS_OF_WEEK.map((day, index) => (
          <div
            key={day}
            className={`py-2 text-center text-sm font-semibold ${DAY_COLORS[index]}`}
          >
            {day}
          </div>
        ))}
      </div>

      {/* 날짜 그리드 */}
      <div className="grid grid-cols-7 overflow-hidden rounded-b-2xl">
        {dates.map((date, index) => {
          if (date === null) {
            return <div key={`empty-${index}`} className="h-11 md:h-28 bg-slate-50/30 m-[1px] rounded-lg" />;
          }

          const { day, dateStr } = date;
          const summary = ledgerDays.get(dateStr);
          const dayExpenses = summary?.expenses ?? [];
          const dayTotal = summary?.total ?? 0;
          const isSelected = selectedDate === dateStr;
          const dayOfWeek = index % 7;
          const isToday = today === dateStr;

          return (
            <div
              key={day}
              data-testid={`calendar-day-${dateStr}`}
              onClick={() => onDateClick(dateStr)}
              className={`h-11 md:h-28 p-0.5 md:p-1.5 cursor-pointer touch-manipulation m-[1px] rounded-lg [-webkit-tap-highlight-color:transparent] ${
                isSelected
                  ? 'bg-blue-50 ring-2 ring-blue-400/50 shadow-sm'
                  : '[@media(hover:hover)]:hover:bg-slate-50/80'
              }`}
            >
              {/* 모바일: 날짜 + 금액만 세로 배치 */}
              <div className="md:hidden flex flex-col items-center pt-1 h-full">
                <span
                  className={`text-xs font-medium ${
                    isToday
                      ? 'winter-today text-white w-5 h-5 rounded-full flex items-center justify-center'
                      : DAY_COLORS[dayOfWeek]
                  }`}
                >
                  {day}
                </span>
                {dayTotal > 0 && (
                  <span className="text-[9px] text-slate-500 mt-0.5">
                    {dayTotal >= 10000 ? `${Math.floor(dayTotal / 10000)}만`
                      : dayTotal >= 1000 ? `${Math.floor(dayTotal / 1000)}천` : `${dayTotal}원`}
                  </span>
                )}
              </div>

              {/* 데스크톱: 기존 레이아웃 */}
              <div className="hidden md:block">
                <div className="flex items-center justify-between mb-1">
                  <span
                    className={`text-sm font-medium ${
                      isToday
                        ? 'winter-today text-white w-6 h-6 rounded-full flex items-center justify-center text-xs'
                        : DAY_COLORS[dayOfWeek]
                    }`}
                  >
                    {day}
                  </span>
                  {dayTotal > 0 && (
                    <span className="text-xs text-slate-500 font-medium">
                      {dayTotal.toLocaleString()}
                    </span>
                  )}
                </div>

                {/* 지출 항목들 */}
                <div className="space-y-0.5 overflow-hidden">
                  {dayExpenses.slice(0, 3).map((expense) => (
                    <div
                      key={expense.id}
                      className="flex items-center gap-1 text-xs truncate"
                    >
                      <span
                        className="w-1.5 h-1.5 rounded-full flex-shrink-0"
                        style={{
                          backgroundColor:
                            (expense.transactionType || 'expense') === 'income'
                              ? '#10B981'
                              : getCategoryColor(expense.category),
                        }}
                      />
                      <span className="truncate text-slate-600">
                        {getLedgerPrimaryText(expense, expense.transactionType || 'expense')}
                      </span>
                    </div>
                  ))}
                  {dayExpenses.length > 3 && (
                    <div className="text-xs text-slate-400">
                      +{dayExpenses.length - 3}건
                    </div>
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
