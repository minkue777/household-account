export function sanitizeDecimalInput(value: string): string {
  const [whole, ...fraction] = value.replace(/[^0-9.]/g, '').split('.');
  return fraction.length ? whole + '.' + fraction.join('') : whole;
}

/** Group only the whole part, preserving a trailing dot and all typed decimal digits. */
export function formatNumericDraft(value: string): string {
  const [whole, fraction] = value.split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return fraction === undefined ? grouped : grouped + '.' + fraction;
}
