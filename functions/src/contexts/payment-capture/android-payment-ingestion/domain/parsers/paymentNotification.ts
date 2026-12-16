import type { AndroidProviderParseResult } from "../model/androidProviderParser";
import { containsSensitiveNotificationContent } from "../policies/containsSensitiveNotificationContent";
import { classifyFinancialNotice } from "./financialNotice";
import { isPaymentPromotion } from "./paymentMessageParser";
import { smsBillProviderParser } from "./smsBillProviderParser";
import { bodyLines, ignoredParseFailure, type ProviderParserContext, type ProviderParserDefinition } from "./providerParsingSupport";

function normalize(value: string): string {
  return value.replace(/\p{Cf}/gu, "").replace(/＊/gu, "*").replace(/승인 +취소/gu, "승인취소").trim();
}

// 패키지가 확인된 앱은 등록된 공급자만 사용합니다. 문자와 앱 식별자가 없는 원문은
// 같은 본문 파서에 맡기며, 은행 전용 출처는 입출금·안내 분류만 허용합니다.
export function parsePaymentNotification(
  input: ProviderParserContext,
  source?: { parser: ProviderParserDefinition | undefined; packageName: string },
): AndroidProviderParseResult {
  const title = normalize(input.title);
  const body = bodyLines(normalize(input.body)).join("\n").replace(/^\[Web발신\][ \t]+/gmu, "[Web발신]\n");
  if (containsSensitiveNotificationContent(body)) return ignoredParseFailure("NOT_COMPLETED_PAYMENT");
  const context = { ...input, title, body };
  const parser = source ? source.parser : smsBillProviderParser;
  const result = parser?.parse(context) ?? ignoredParseFailure("UNRECOGNIZED_BANK_NOTICE");
  if (result.kind !== "Parsed") {
    const notice = classifyFinancialNotice(context, source?.packageName);
    return notice ? { kind: "Ignored", code: "FINANCIAL_NOTICE", notice } : result;
  }
  if (isPaymentPromotion(body)) return ignoredParseFailure("PROMOTION");
  const { payment, balance } = result;
  const transaction = payment ?? result.foreignCurrencyPayment;
  if (!transaction) return result;
  if (/거절|거부|실패|미승인|부분\s*취소|(?:승인|취소)\s*(?:요청|신청)/u.test(title) ||
      (title.includes("취소") && transaction.type === "approval") ||
      (payment && payment.amountInWon <= 0) ||
      (!transaction.localCurrencyType && /^알\s*수\s*없음$/u.test(transaction.merchant))) {
    return balance ? { kind: "Parsed", balance } : ignoredParseFailure("NOT_COMPLETED_PAYMENT");
  }
  return result;
}
