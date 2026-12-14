'use client';

interface AmountInputProps {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  className?: string;
  formatOnBlur?: boolean;
}

/**
 * 금액 입력 컴포넌트 (원 단위 표시 포함)
 */
export default function AmountInput({
  id,
  value,
  onChange,
  placeholder = '0',
  className = '',
  formatOnBlur = false,
}: AmountInputProps) {
  const grouped = formatOnBlur && /^\d+$/.test(value) && Number.isSafeInteger(Number(value));
  return (
    <div className="relative amount-input">
      <input
        id={id}
        type="number"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className={`peer w-full px-3 py-2 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-700 pr-10 ${className}`}
      />
      {grouped && (
        <span aria-hidden="true" className="expense-amount-display pointer-events-none bg-white peer-focus:invisible">
          <span>{Number(value).toLocaleString('ko-KR')}</span>
          <span className="text-[15px] font-medium">원</span>
        </span>
      )}
      <span className={`pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 ${grouped ? 'invisible peer-focus:visible' : ''}`}>
        원
      </span>
    </div>
  );
}
