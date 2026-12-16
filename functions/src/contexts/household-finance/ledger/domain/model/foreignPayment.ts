/** 원 결제 증거와 등록 시 확정한 원화 환산 근거. 통계 금액은 계속 amountInWon을 사용합니다. */
export interface ForeignPayment {
  readonly currency: "JPY" | "USD";
  /** 통화의 기본 단위로 보관합니다. 달러는 센트까지만 허용합니다. */
  readonly amount: number;
  readonly rateInWon: number;
  readonly rateDate: string;
  readonly provider: "frankfurter-ecb";
}

export function readForeignPayment(value: unknown): ForeignPayment | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const data = value as Record<string, unknown>;
  if ((data.currency !== "JPY" && data.currency !== "USD") ||
      typeof data.amount !== "number" || data.amount <= 0 ||
      typeof data.rateInWon !== "number" || !Number.isFinite(data.rateInWon) || data.rateInWon <= 0 ||
      typeof data.rateDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(data.rateDate) ||
      data.provider !== "frankfurter-ecb") return undefined;
  const scale = data.currency === "USD" ? 100 : 1;
  const units = Math.round(data.amount * scale);
  if (!Number.isSafeInteger(units) || units / scale !== data.amount) return undefined;
  return { currency: data.currency, amount: data.amount, rateInWon: data.rateInWon,
    rateDate: data.rateDate, provider: data.provider };
}
