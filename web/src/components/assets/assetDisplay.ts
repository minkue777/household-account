import type { StockHolding } from '@/types/asset';

export const formatCoinValue = new Intl.NumberFormat('ko-KR', { maximumFractionDigits: 8 }).format;
// 지수 표기 없이 소수 보유량을 입력란에서 그대로 왕복합니다.
export const stockQuantityDraft = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 17, useGrouping: false }).format;
export const formatWon = new Intl.NumberFormat('ko-KR', { maximumFractionDigits: 0 }).format;
export const formatSignedWon = new Intl.NumberFormat('ko-KR', {
  maximumFractionDigits: 0, signDisplay: 'exceptZero',
}).format;

// 원화 환산 시세의 반올림은 표시할 때만 적용한다. 펀드 기준가는 소수점을 유지한다.
export function formatStockPrice(price: number, market: StockHolding['market']) {
  return market === 'US' ? formatWon(price) : price.toLocaleString('ko-KR', { maximumFractionDigits: 4 });
}

export function formatHoldingCode(code: string, market?: StockHolding['market']) {
  if (code === 'FUND:K55301EW0012') return '펀드 · EW001';
  if (market === 'US' && code.startsWith('US:')) return `미국 · ${code.slice(3)}`;
  return code;
}

export function profitColor(amount: number) {
  return amount > 0 ? 'text-red-500' : amount < 0 ? 'text-blue-500' : 'text-slate-600';
}
