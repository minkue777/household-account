import type { AndroidProviderParseResult } from "../../model/androidProviderParser";
import {
  amountInWon,
  bodyLines,
  embeddedOccurrence,
  ignoredParseFailure,
  type ProviderParserContext,
} from "../providerParsingSupport";

const SAMSUNG_CARD_PATTERN = /삼성([0-9*xX]{4})\s*(승인\s*취소|승인|취소)/u;
const SAMSUNG_AMOUNT_LINE_PATTERN =
  /^(-?[\d,]+)원(?:\s*(?:일시불|(?:\d{1,2}개월\s*)?할부))?$/u;
const SAMSUNG_CUMULATIVE_LINE_PATTERN = /^(?:누적|총누적)/u;
const SAMSUNG_DATE_MERCHANT_PATTERN =
  /(\d{2})\/(\d{2})\s+(\d{2}):(\d{2})\s+(.+)/u;

export function parseSamsung(
  context: ProviderParserContext,
): AndroidProviderParseResult {
  const card = SAMSUNG_CARD_PATTERN.exec(context.body);
  if (card === null) return ignoredParseFailure();
  const dateMerchant = SAMSUNG_DATE_MERCHANT_PATTERN.exec(context.body);
  if (dateMerchant === null) return ignoredParseFailure();
  let amountMatch: RegExpExecArray | null = null;
  for (const line of bodyLines(context.body)) {
    if (SAMSUNG_CUMULATIVE_LINE_PATTERN.test(line)) continue;
    amountMatch = SAMSUNG_AMOUNT_LINE_PATTERN.exec(line);
    if (amountMatch !== null) break;
  }
  if (amountMatch === null) return ignoredParseFailure();
  const cancellation = card[2] !== "승인";
  if (!cancellation && amountMatch[1].startsWith("-")) {
    return ignoredParseFailure();
  }
  // 카드사의 음수 표기는 취소 헤더가 확인됐을 때만 양의 원금으로 바꿉니다.
  const amount = amountInWon(
    cancellation ? amountMatch[1].replace(/^-/, "") : amountMatch[1],
  );
  const [, month, day, hour, minute] = dateMerchant;
  const occurred = embeddedOccurrence({ context, month, day, hour, minute });
  if (amount === undefined || amount <= 0 || occurred.kind === "failure") {
    return ignoredParseFailure(
      occurred.kind === "failure" ? occurred.code : "INVALID_AMOUNT",
    );
  }
  return {
    kind: "Parsed",
    payment: {
      type: cancellation ? "cancellation" : "approval",
      amountInWon: amount,
      occurredLocalDate: occurred.occurredLocalDate,
      occurredLocalTime: occurred.occurredLocalTime,
      merchant: dateMerchant[5].trim(),
      cardCompany: "삼성",
      maskedCardToken: card[1],
    },
  };
}
