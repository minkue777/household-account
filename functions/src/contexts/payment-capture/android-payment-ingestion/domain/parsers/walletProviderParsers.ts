import type { AndroidProviderParseResult } from "../model/androidProviderParser";
import { containsSensitiveNotificationContent } from "../policies/containsSensitiveNotificationContent";
import {
  amountInWon,
  bodyLines,
  ignoredParseFailure,
  paymentAtReceivedTime,
  receivedLocalTime,
  type ProviderParserContext,
  type ProviderParserDefinition,
} from "./providerParsingSupport";

const NAVER_PAYMENT_PATTERN =
  /(.+?)에서\s*([\d,]+)원을?\s*결제(?:되었습니다|되었어요|됐어요|했습니다|했어요)/u;
const NAVER_TITLE_PATTERN = /^네이버페이\s*/u;
const DIRECTIONAL_FORMATTING_PATTERN = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

export const TOSS_YEN_MARKER = /JPY\s*결제/u;
const TOSS_AMOUNT_EVENT_PATTERN = /([\d,]+)원\s*(결제(?:\s*취소)?)/u;
const TOSS_MERCHANT_PATTERN =
  /(?:토스뱅크\s*체크카드|페이스페이\s*\(토스뱅크\))\s*\|\s*(.+)/u;
const TOSS_AMOUNT_MERCHANT_PATTERN =
  /[\d,]+원\s*결제(?:\s*취소)?\s*\|\s*(.+)/u;
const TOSS_PAYMENT_COMPLETE_PATTERN =
  /^([\d,]+)원 (결제 완료)\n토스뱅크 *・ *([^\n]+)(?:\n|$)/u;

const KAKAO_PAYMENT_TITLE_PATTERN = /결제가\s*완료되었어요/u;
const KAKAO_PAYMENT_BODY_PATTERN =
  /(.+?)에서\s*([\d,]+)원을\s*결제했어요\.?/u;
const KAKAO_APP_PREFIX_PATTERN = /^카카오페이\s*/u;
const KAKAO_TITLE_PREFIX_PATTERN = /^결제가\s*완료되었어요\s*/u;

const ONNURI_PAYMENT_PATTERN =
  /(?:\[디지털온누리상품권\]\s*)?(?:결제되었어요\s*)?(?:[^,\n]+님,\s*)?(.+?)에서\s*([\d,]+)원이\s*결제(?:되었습니다|되었어요)/u;

function parseNaver(context: ProviderParserContext): AndroidProviderParseResult {
  const lines = bodyLines(context.body).map((line) =>
    line.replace(DIRECTIONAL_FORMATTING_PATTERN, ""),
  );
  const hasMarker = lines.some((line) => NAVER_TITLE_PATTERN.test(line)) ||
    context.body.includes("네이버페이");
  if (!hasMarker) return ignoredParseFailure();
  for (const line of lines) {
    const match = NAVER_PAYMENT_PATTERN.exec(
      line.replace(NAVER_TITLE_PATTERN, "").trim(),
    );
    if (match === null) continue;
    const amount = amountInWon(match[2]);
    if (amount === undefined) return ignoredParseFailure("INVALID_AMOUNT");
    return paymentAtReceivedTime({
      context,
      payment: {
        type: "approval",
        amountInWon: amount,
        merchant: match[1].trim(),
        cardCompany: "네이버페이",
      },
    });
  }
  return ignoredParseFailure();
}

function parseTossYen(context: ProviderParserContext): AndroidProviderParseResult {
  if (context.body.includes("가승인")) return { kind: "Ignored", code: "PREAUTHORIZATION" };
  const lines = bodyLines(context.body);
  const charges = lines.filter(line => line.includes("결제") || line.includes("취소"));
  const merchants = lines.filter(line => TOSS_MERCHANT_PATTERN.test(line));
  if (charges.length !== 1 || merchants.length !== 1 || containsSensitiveNotificationContent(context.body) ||
      /광\s*고|거절|거부|실패|예정|승인/u.test(context.body)) return ignoredParseFailure();
  const yen = /^([\d,]+) JPY 결제( *취소)?$/u.exec(charges[0]);
  if (!yen) return ignoredParseFailure();
  const merchant = TOSS_MERCHANT_PATTERN.exec(merchants[0])?.[1]?.trim();
  const amount = amountInWon(yen[1]);
  const received = receivedLocalTime(context);
  if (!merchant || !amount || !received) return ignoredParseFailure();
  return { kind: "Parsed", foreignCurrencyPayment: {
    type: yen[2] ? "cancellation" : "approval", currency: "JPY", amount,
    merchant, cardCompany: "토스", occurredLocalDate: received.localDate,
    occurredLocalTime: received.localTime, timeSource: received.timeSource,
  } };
}

function parseToss(context: ProviderParserContext): AndroidProviderParseResult {
  if (/^\d[\d,]*\s*걸음$/u.test(context.title)) return ignoredParseFailure();
  if (TOSS_YEN_MARKER.test(context.body)) return parseTossYen(context);
  const normalized = bodyLines(context.body).join("\n").trim();
  const completed = TOSS_PAYMENT_COMPLETE_PATTERN.exec(normalized);
  const amountEvent = completed ?? TOSS_AMOUNT_EVENT_PATTERN.exec(normalized);
  const merchant = (completed?.[3] ?? TOSS_MERCHANT_PATTERN.exec(normalized)?.[1] ??
    TOSS_AMOUNT_MERCHANT_PATTERN.exec(normalized)?.[1])?.trim();
  if (amountEvent === null || !merchant) return ignoredParseFailure();
  if (merchant.includes("가승인")) {
    return { kind: "Ignored", code: "PREAUTHORIZATION" };
  }
  const grossAmount = amountInWon(amountEvent[1]);
  if (grossAmount === undefined) {
    return ignoredParseFailure("INVALID_AMOUNT");
  }
  const cancellation = amountEvent[2].includes("취소");
  return paymentAtReceivedTime({
    context,
    payment: {
      type: cancellation ? "cancellation" : "approval",
      amountInWon: grossAmount,
      ...(cancellation ? {} : { approvalAmountInWon: grossAmount }),
      merchant,
      cardCompany: "토스",
    },
  });
}

function sanitizeKakaoLine(value: string): string {
  return value
    .replace(KAKAO_APP_PREFIX_PATTERN, "")
    .replace(KAKAO_TITLE_PREFIX_PATTERN, "")
    .trim();
}

function parseKakao(context: ProviderParserContext): AndroidProviderParseResult {
  const lines = bodyLines(context.body);
  const joined = lines.join(" ");
  if (!KAKAO_PAYMENT_TITLE_PATTERN.test(joined)) return ignoredParseFailure();
  const combined = sanitizeKakaoLine(joined);
  const candidates = [...lines.map(sanitizeKakaoLine), combined];
  const payment = candidates
    .map((candidate) => KAKAO_PAYMENT_BODY_PATTERN.exec(candidate))
    .find((match) => match !== null);
  if (payment === undefined || payment === null) return ignoredParseFailure();
  const amount = amountInWon(payment[2]);
  if (amount === undefined) return ignoredParseFailure("INVALID_AMOUNT");
  return paymentAtReceivedTime({
    context,
    payment: {
      type: "approval",
      amountInWon: amount,
      merchant: payment[1].trim(),
      cardCompany: "카카오페이",
    },
  });
}

function parseOnnuri(context: ProviderParserContext): AndroidProviderParseResult {
  const normalized = bodyLines(context.body).join(" ").trim();
  const payment = ONNURI_PAYMENT_PATTERN.exec(normalized);
  if (payment === null) return ignoredParseFailure();
  const amount = amountInWon(payment[2]);
  if (amount === undefined) return ignoredParseFailure("INVALID_AMOUNT");
  return paymentAtReceivedTime({
    context,
    payment: {
      type: "approval",
      amountInWon: amount,
      merchant: payment[1].trim(),
      cardCompany: "온누리상품권",
    },
  });
}

export const naverPayProviderParser: ProviderParserDefinition = {
  parserId: "naver-pay-parser",
  supportedPackages: ["com.naverfin.payapp"],
  parse: parseNaver,
};

export const tossBankProviderParser: ProviderParserDefinition = {
  parserId: "toss-bank-parser",
  supportedPackages: ["viva.republica.toss"],
  parse: parseToss,
};

export const kakaoPayProviderParser: ProviderParserDefinition = {
  parserId: "kakao-pay-parser",
  supportedPackages: ["com.kakaopay.app"],
  parse: parseKakao,
};

export const digitalOnnuriProviderParser: ProviderParserDefinition = {
  parserId: "digital-onnuri-parser",
  supportedPackages: ["com.komsco.kpay"],
  parse: parseOnnuri,
};
