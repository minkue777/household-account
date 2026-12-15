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
  hanaCardProviderParser,
  kbCardProviderParser,
  lotteCardProviderParser,
  nhPayProviderParser,
  payboocProviderParser,
  samsungCardProviderParser,
} from "./cardProviderParsers";
import { hasHanaCardHeader } from "./cards/hanaCard";
import {
  daejeonLocalCurrencyProviderParser,
  gyeonggiLocalCurrencyProviderParser,
} from "./localCurrencyProviderParsers";
import {
  digitalOnnuriProviderParser,
  kakaoPayProviderParser,
  naverPayProviderParser,
  tossBankProviderParser,
} from "./walletProviderParsers";

const NH_SENDER_PATTERN = /^\[NH농협카드\]$/u;
const NH_BILLING_PATTERN = /(\d{2})월분\s+(.+?)\s+([\d,]+)원/u;
const NH_COMPLETION_PATTERN = /카드\s*정상\(승인\)납부\s*완료\.?/u;
const PROMOTION = /(?:^|[\s\[(])광고(?:$|[\s\]):：])|신청\s*마감|이벤트\s*(?:안내|응모)|쿠폰\s*(?:받기|도착|안내)|혜택\s*(?:안내|받기)/u;

const SMS_PAYMENT_PARSERS: readonly ProviderParserDefinition[] = [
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
];

function smsCandidates(value: string): readonly string[] {
  const lines = bodyLines(value);
  return lines.slice(0, 3).map((_, index) => lines.slice(index).join("\n"));
}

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

function smsLocalCurrencyParser(context: ProviderParserContext): ProviderParserDefinition | undefined {
  // 거래 상대가 발신명처럼 한 줄에 표시되더라도 입출금 금액은 은행 계좌의 거래입니다.
  if (/(?:입금|출금|이체)\s*[:：]?\s*\d|\d원\s*(?:입금|출금|이체)/u.test(context.body)) return undefined;
  const lines = bodyLines(context.body);
  const firstBodyLine = lines.find(line => line !== context.title && line !== "[Web발신]");
  // 일부 경기 문자는 발신명 대신 마지막 줄에 지갑 이름과 총 보유 잔액을 붙입니다.
  const walletLine = lines.find(line => /\s총\s*보유\s*잔액\s*[\d,]+원$/u.test(line));
  for (const line of [context.title, firstBodyLine, walletLine]) {
    if (!line) continue;
    const header = line.replace(/^\[Web발신\]\s*/u, "").replace(/^\[([^\]]+)\]/u, "$1 ").trim();
    const [label, ...detail] = header.split(/\s+/u);
    if (detail.length > 0 && !/^(?:결제|승인|사용|충전|(?:총\s*)?(?:보유\s*)?잔액|(?:1Q\s*|농협\s*)?체크카드)/u.test(detail.join(" "))) continue;
    const service = label.split("_")[0];
    if (service === "여민전" || service === "세종지역화폐") return undefined;
    if (["대전사랑카드", "온통대전", "대전지역화폐"].includes(service)) return daejeonLocalCurrencyProviderParser;
    if (/^[가-힣]*지역화폐$/u.test(service)) return gyeonggiLocalCurrencyProviderParser;
  }
  return undefined;
}

function parseSms(context: ProviderParserContext): AndroidProviderParseResult {
  // 금액만 있어도 전송되는 문자·카카오톡에서 광고의 결제 예시를 등록하지 않습니다.
  if (PROMOTION.test(context.body)) return ignoredParseFailure("PROMOTION");
  // 하나카드의 다섯 행은 한 묶음입니다. 앞 행을 잘라 다른 거래로 재시도하지 않습니다.
  const candidates = smsCandidates(context.body);
  if (candidates.some(hasHanaCardHeader)) return hanaCardProviderParser.parse(context);
  const localCurrencyParser = smsLocalCurrencyParser(context);
  for (const candidate of candidates) {
    const candidateContext = { ...context, body: candidate };
    for (const parser of SMS_PAYMENT_PARSERS) {
      if ((parser === gyeonggiLocalCurrencyProviderParser || parser === daejeonLocalCurrencyProviderParser)
        && parser !== localCurrencyParser) continue;
      const result = parser.parse(candidateContext);
      if (result.kind === "Parsed") {
        return result;
      }
    }
    const bill = parseNhBill(candidateContext);
    if (bill.kind === "Parsed") return bill;
  }
  return ignoredParseFailure("NOT_COMPLETED_PAYMENT");
}

export const smsBillProviderParser: ProviderParserDefinition = {
  parserId: "sms-card-message-parser",
  supportedPackages: [
    "com.google.android.apps.messaging",
    "com.samsung.android.messaging",
    "com.android.mms",
  ],
  parse: parseSms,
};
