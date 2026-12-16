import { parseNonNegativeInteger } from './decimalInput';

export const splitMonthsMinMessage = '분할 개월 수는 2 이상의 정수로 입력해 주세요.';

export function parseValidSplitMonths(input: string): number | null {
  const months = parseNonNegativeInteger(input);
  return months !== null && months >= 2 ? months : null;
}
