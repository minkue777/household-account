/** 금액이나 개월 수 입력에서 소수점을 지우거나 지수 앞 숫자만 읽지 않습니다. */
export function parseNonNegativeInteger(value: string): number | null {
  if (!/^\d+$/.test(value)) return null;
  const amount = Number(value);
  return Number.isSafeInteger(amount) ? amount : null;
}

// 입력 중인 점과 마지막 0은 보존하되 부호·지수·소수점을 지워 다른 금액을 만들지 않습니다.
export function numericDraft(raw: string, decimal = false): string | null {
  const value = raw.replace(/,/g, '');
  if (!value) return '';
  if (!decimal) return parseNonNegativeInteger(value) === null ? null : value;
  return /^\d*\.?\d*$/.test(value) && (value === '.' || Number(value) <= Number.MAX_SAFE_INTEGER)
    ? value : null;
}

export function changeNumericDraft(raw: string, onChange: (value: string) => void, decimal = false) {
  const value = numericDraft(raw, decimal);
  if (value !== null) onChange(value);
}

/** Group only the whole part, preserving a trailing dot and all typed decimal digits. */
export function formatNumericDraft(value: string): string {
  const [whole, fraction] = value.split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return fraction === undefined ? grouped : grouped + '.' + fraction;
}
