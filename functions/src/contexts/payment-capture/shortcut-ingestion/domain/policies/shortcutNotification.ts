import {
  parsePaymentNotification,
  type PaymentOccurrenceYearResolver,
} from "../../../android-payment-ingestion/public";
import type {
  ParseShortcutCardMessageInput,
  ShortcutCardMessageParseResult,
} from "../model/shortcutCardMessage";

const MARKER = "[카드알림]";
const UNSUPPORTED = { kind: "Rejected", code: "UNSUPPORTED_MESSAGE" } as const;

export function isShortcutNotification(message: string): boolean {
  return message.replace(/\p{Cf}/gu, "").trimStart().startsWith(MARKER);
}

export function parseShortcutCardMessage(input: {
  readonly command: ParseShortcutCardMessageInput;
  readonly resolveOccurrenceYear: PaymentOccurrenceYearResolver;
}): ShortcutCardMessageParseResult {
  const message = input.command.message.replace(/\p{Cf}/gu, "").trim();
  const lines = message.split(/\r\n|[\n\r\u2028\u2029]/u).map(line => line.trim());
  // 단축어의 표지만 벗겨 Android 알림과 같은 제목·원문 형태로 전달합니다.
  const notification = isShortcutNotification(message);
  if (notification && lines.shift() !== MARKER) return UNSUPPORTED;
  const result = parsePaymentNotification({
    title: notification && lines.length > 1 ? lines[0] : "",
    body: lines.join("\n"),
    clockNow: input.command.receivedAt,
    resolveOccurrenceYear: input.resolveOccurrenceYear,
  });
  if (result.kind !== "Parsed") {
    if (result.notice) return { kind: "Classified", notice: result.notice };
    const { code } = result;
    if (code === "INVALID_DATE" || code === "INVALID_TIME" || code === "CARD_COMPANY_REQUIRED" ||
        code === "UNSUPPORTED_CARD_COMPANY" || code === "AMOUNT_NOT_POSITIVE" ||
        code === "AMOUNT_NOT_FINITE" || code === "AMOUNT_OUT_OF_RANGE") {
      return { kind: "Rejected", code };
    }
    return UNSUPPORTED;
  }
  if (result.foreignCurrencyPayment) return { kind: "ForeignPayment", foreignCurrencyPayment: result.foreignCurrencyPayment };
  const { payment, balance } = result;
  if (!payment) return balance ? { kind: "BalanceOnly", balance } : UNSUPPORTED;
  return {
    kind: "Parsed",
    observationType: payment.type,
    amountInWon: payment.amountInWon,
    ...(payment.approvalAmountInWon === undefined ? {} : { approvalAmountInWon: payment.approvalAmountInWon }),
    ...(payment.localCurrencyType ? { localCurrencyType: payment.localCurrencyType } : {}),
    ...(balance ? { balance } : {}),
    occurredLocalDate: payment.occurredLocalDate,
    occurredLocalTime: payment.occurredLocalTime,
    merchant: payment.merchant,
    cardEvidence: {
      companyLabel: payment.cardCompany,
      ...(payment.maskedCardToken ? { maskedToken: payment.maskedCardToken.replace(/[X*]/gu, "x") } : {}),
    },
  };
}
