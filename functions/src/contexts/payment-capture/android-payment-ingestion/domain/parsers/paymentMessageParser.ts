import type { AndroidProviderParseResult } from "../model/androidProviderParser";
import {
  amountInWon,
  bodyLines,
  ignoredParseFailure,
  paymentAtReceivedTime,
  type ProviderParserContext,
  type ProviderParserDefinition,
} from "./providerParsingSupport";
import {
  kbCardProviderParser,
  lotteCardProviderParser,
  nhPayProviderParser,
  payboocProviderParser,
  samsungCardProviderParser,
} from "./cardProviderParsers";
import { completedLocalMessage, localCurrencyProvider } from "./localCurrencyMessage";
import { containsSensitiveNotificationContent } from "../policies/containsSensitiveNotificationContent";
import { parseStandardCardMessage, standardCardHeaderFailure } from "./cards/standardCardMessage";
import { hasHanaCardHeader, hasHanaPayHeader, parseHana, parseHanaPay } from "./cards/hanaCard";
import { parseHyundai } from "./cards/hyundaiCard";
import { parseLotteMerchantFirstMessage } from "./cards/lotteCard";
import { parseShinhanAlert } from "./cards/shinhanCard";
import {
  daejeonLocalCurrencyProviderParser,
  gyeonggiLocalCurrencyProviderParser,
  sejongLocalCurrencyProviderParser,
} from "./localCurrencyProviderParsers";
import {
  digitalOnnuriProviderParser,
  kakaoPayProviderParser,
  naverPayProviderParser,
  TOSS_YEN_MARKER,
  tossBankProviderParser,
} from "./walletProviderParsers";

const NH_SENDER_PATTERN = /^\[NH농협카드\]$/u;
const NH_BILLING_PATTERN = /(\d{2})월분\s+(.+?)\s+([\d,]+)원/u;
const NH_COMPLETION_PATTERN = /카드\s*정상\(승인\)납부\s*완료\.?/u;
const PROMOTION = /(?:^|[\s\[(])광\s*고(?:$|[\s\]):：])|신청\s*마감|이벤트\s*(?:안내|응모)|쿠폰\s*(?:받기|도착|안내)|혜택\s*(?:안내|받기)/u;

export const PAYMENT_PROVIDERS: readonly ProviderParserDefinition[] = [
  kbCardProviderParser,
  nhPayProviderParser,
  naverPayProviderParser,
  tossBankProviderParser,
  kakaoPayProviderParser,
  digitalOnnuriProviderParser,
  payboocProviderParser,
  samsungCardProviderParser,
  lotteCardProviderParser,
  gyeonggiLocalCurrencyProviderParser,
  daejeonLocalCurrencyProviderParser,
  sejongLocalCurrencyProviderParser,
];

function parseNhBill(
  context: ProviderParserContext,
): AndroidProviderParseResult {
  const lines = bodyLines(context.body);
  if (
    !lines.some((line) => NH_SENDER_PATTERN.test(line)) ||
    !lines.some((line) => NH_COMPLETION_PATTERN.test(line))
  ) {
    return ignoredParseFailure("NOT_COMPLETED_PAYMENT");
  }
  const amountIndex = lines.findIndex((line) => NH_BILLING_PATTERN.test(line));
  if (amountIndex < 0) return ignoredParseFailure("NOT_COMPLETED_PAYMENT");
  const match = NH_BILLING_PATTERN.exec(lines[amountIndex]);
  if (match === null) return ignoredParseFailure("NOT_COMPLETED_PAYMENT");
  const amount = amountInWon(match[3]);
  if (amount === undefined) return ignoredParseFailure("INVALID_AMOUNT");
  const billingLabel = `${match[1]}월분 ${match[2].trim()}`;
  const merchant = billingLabel.includes("관리비")
    ? billingLabel
    : [
        ...lines
          .slice(0, amountIndex)
          .filter((line) => line !== "[Web발신]" && !NH_SENDER_PATTERN.test(line)),
        billingLabel,
      ].join(" ").trim() || billingLabel;
  return paymentAtReceivedTime({
    context,
    payment: {
      type: "approval",
      amountInWon: amount,
      merchant,
      cardCompany: "농협",
    },
  });
}

export function isPaymentPromotion(body: string): boolean {
  return PROMOTION.test(body);
}

export function parsePaymentMessage(context: ProviderParserContext): AndroidProviderParseResult {
  const body = context.body.replace(/\p{Cf}/gu, "").replace(/＊/gu, "*").replace(/승인 +취소/gu, "승인취소");
  if (PROMOTION.test(body)) return ignoredParseFailure("PROMOTION");
  if (/^삼성[\d*xX]/u.test(context.title) || containsSensitiveNotificationContent(body) || /거절|거부|실패|미승인|부분\s*취소/u.test(body) ||
      (body.match(/\d{1,2}\/\d{1,2}\s+\d{1,2}:\d{2}/gu)?.length ?? 0) > 1) {
    return ignoredParseFailure("NOT_COMPLETED_PAYMENT");
  }
  // 엔화 결제와 취소가 묶인 원문을 앞 행부터 잘라 단일 거래로 재시도하지 않습니다.
  if (TOSS_YEN_MARKER.test(body)) return tossBankProviderParser.parse({ ...context, body });
  const lines = bodyLines(body);
  // 임의로 앞 행을 자르면 거절 사유나 다른 거래의 금액을 지우고 재시도하게 됩니다.
  const candidates = [lines.join("\n")];
  let start = 0;
  if (context.title && lines[0] === context.title) start++;
  if (lines[start] === "[Web발신]") start++;
  const receipt = start ? lines.slice(start) : lines;
  if (start && receipt.length) candidates.push(receipt.join("\n"));
  // 본문 전체를 검증하는 카드 형식은 앞 행을 잘라 다른 거래로 재시도하지 않습니다.
  if (candidates.some(hasHanaPayHeader)) return parseHanaPay({ ...context, body });
  if (candidates.some(hasHanaCardHeader)) return parseHana({ ...context, body });
  const hyundai = parseHyundai(context, receipt);
  if (hyundai) return hyundai;
  if (candidates.some(line => /^신한카드\(/u.test(line))) return parseShinhanAlert({ ...context, body });
  const lotte = parseLotteMerchantFirstMessage({ ...context, body });
  if (lotte) return lotte;
  const local = localCurrencyProvider({ ...context, body });
  for (const candidate of candidates) {
    if (candidate !== body && /\d\s*원|[0-9*xX]{4}\s*승인/u.test(context.title)) break;
    const input = { ...context, body: candidate };
    for (const parser of PAYMENT_PROVIDERS) {
      const currency = parser === gyeonggiLocalCurrencyProviderParser || parser === daejeonLocalCurrencyProviderParser
        || parser === sejongLocalCurrencyProviderParser;
      if (currency && parser !== local) continue;
      const result = parser.parse(input);
      if (currency && (result.kind === "Parsed" || result.notice) && !completedLocalMessage({ ...context, body }, result)) {
        return ignoredParseFailure("NOT_COMPLETED_PAYMENT");
      }
      if (result.kind !== "Parsed") {
        if (result.notice || result.code === "INVALID_DATE" || result.code === "INVALID_TIME") return result;
        continue;
      }
      if (parser === digitalOnnuriProviderParser && !/^(?:\[디지털온누리상품권\]|결제되었어요\s+\S+님,)/u.test(candidate)) continue;
      if (parser === tossBankProviderParser && !/토스뱅크|^토스\n/u.test(candidate)) continue;
      return result;
    }
    const standard = parseStandardCardMessage(input);
    if (standard) return standard;
    const bill = parseNhBill(input);
    if (bill.kind === "Parsed") return bill;
  }
  return ignoredParseFailure(standardCardHeaderFailure(lines.find(line => line !== context.title && line !== "[Web발신]") ?? "")
    ?? "NOT_COMPLETED_PAYMENT");
}
