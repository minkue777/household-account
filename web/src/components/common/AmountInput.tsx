'use client';

interface AmountInputProps {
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
  value,
  onChange,
  placeholder = '0',
  className = '',
  formatOnBlur = false,
}: AmountInputProps) {
  const grouped = formatOnBlur && /^\d{4,}$/.test(value) && Number.isSafeInteger(Number(value));
  return (
    <div className="relative amount-input">
      <input
        type="number"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className={`peer w-full px-3 py-2 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 pr-10 ${className}`}
      />
      {grouped && (
        <span aria-hidden="true" className="pointer-events-none absolute inset-px flex items-center rounded-[9px] bg-white pl-3 pr-10 peer-focus:hidden">
          <span className="truncate">{Number(value).toLocaleString('ko-KR')}</span>
        </span>
      )}
      <span className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400">
        원
      </span>
    </div>
  );
}
