import type { ForeignPayment } from "../../../../../household-finance/ledger/public";

export interface PaymentExchangeRatePort {
  /** 결제일 이후의 관측을 사용하지 않습니다. 휴일에는 직전 제공일을 반환합니다. */
  getRateInWon(currency: ForeignPayment["currency"], date: string): Promise<
    Pick<ForeignPayment, "rateInWon" | "rateDate" | "provider"> | undefined
  >;
}
