import type { AndroidProviderParseResult, FinancialNotice } from "../../../android-payment-ingestion/public";

type ParsedNotification = Extract<AndroidProviderParseResult, { kind: "Parsed" }>;
type ShortcutBalance = NonNullable<ParsedNotification["balance"]>;

export type ShortcutCardMessageParseResult =
  | { readonly kind: "Classified"; readonly notice: FinancialNotice }
  | {
      readonly kind: "Parsed";
      readonly observationType: "approval" | "cancellation";
      readonly amountInWon: number;
      readonly approvalAmountInWon?: number;
      readonly localCurrencyType?: ShortcutBalance["localCurrencyType"];
      readonly balance?: ShortcutBalance;
      readonly occurredLocalDate: string;
      readonly occurredLocalTime: string;
      readonly merchant: string;
      readonly cardEvidence: {
        readonly companyLabel: string;
        readonly maskedToken?: string;
      };
    }
  | { readonly kind: "BalanceOnly"; readonly balance: ShortcutBalance }
  | {
      readonly kind: "ForeignPayment";
      readonly foreignCurrencyPayment: NonNullable<ParsedNotification["foreignCurrencyPayment"]>;
    }
  | {
      readonly kind: "Rejected";
      readonly unverifiedSender?: true;
      readonly code:
        | "CARD_COMPANY_REQUIRED"
        | "UNSUPPORTED_CARD_COMPANY"
        | "AMOUNT_NOT_POSITIVE"
        | "AMOUNT_NOT_FINITE"
        | "AMOUNT_OUT_OF_RANGE"
        | "INVALID_DATE"
        | "INVALID_TIME"
        | "UNSUPPORTED_MESSAGE";
    };

export interface ParseShortcutCardMessageInput {
  readonly message: string;
  readonly receivedAt: string;
  readonly zoneId: "Asia/Seoul";
}
