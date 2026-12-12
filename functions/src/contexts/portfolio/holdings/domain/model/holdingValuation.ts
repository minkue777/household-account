export type PositionKind =
  | "stock"
  | "etf"
  | "etn"
  | "fund"
  | "bond"
  | "cash"
  | "manual"
  | "crypto"
  | "physical-gold";

export interface QuoteObservation {
  priceInWon: number;
  observedAt: string;
  provider: string;
  sourcePrice?: number;
  sourceCurrency?: "USD";
  quoteProvider?: string;
  quoteObservedAt?: string;
  exchangeRateDate?: string;
  exchangeRateObservedAt?: string;
  exchangeRateProvider?: "frankfurter-v2";
}
