import type { AndroidProviderParseResult } from "../../model/androidProviderParser";
import { CARD_SUMMARY, INVALID_CARD_MERCHANT } from "./standardCardMessage";
import {
  amountInWon,
  bodyLines,
  embeddedOccurrence,
  ignoredParseFailure,
  paymentAtReceivedTime,
  type ProviderParserContext,
} from "../providerParsingSupport";

const SAMSUNG_CARD_PATTERN = /^(?:\[Web발신\]\s*)?삼성([0-9*xX]{4})\s*(승인\s*취소|승인|취소)(?:\s+[가-힣]+\*+[가-힣]*)?$/u;
const SAMSUNG_AMOUNT_LINE_PATTERN =
  /^(-?[\d,]+)원(?:\s*(?:일시불|체크|(?:\d{1,2}개월\s*)?할부))?$/u;
const SAMSUNG_DATE_MERCHANT_PATTERN =
  /^(\d{2})\/(\d{2})\s+(\d{2}):(\d{2})\s+(.+)$/u;
const SAMSUNG_POSTPAID_TRANSIT =
  /^(?:삼성카드 승인안내\n)?\[삼성카드\](\d{4})\n(0?[1-9]|1[0-2])월접수 +후불교통\n\(버스\+지하철\+통행료\)\n합계 +([\d,]+)원$/u;

function validTail(lines: readonly string[]): boolean {
  const tail = CARD_SUMMARY.test(lines[0] ?? "") ? lines.slice(1) : lines;
  // 문자에 별도 발신자의 관리비 납부 완료 안내까지 붙어 있으면 카드 승인을 우선합니다.
  return tail.length === 0 || (tail.length === 3 && tail[0] === "[NH농협카드]" &&
    /^\d{2}월분\s+.+\s+[\d,]+원$/u.test(tail[1]) && /^카드\s*정상\(승인\)납부\s*완료\.?$/u.test(tail[2]));
}

export function parseSamsung(
  context: ProviderParserContext,
): AndroidProviderParseResult {
  const { body, title } = context;
  if (!body.includes("삼성") || /광\s*고|거절|거부|실패|예정|미승인|부분\s*취소/u.test(body)) {
    return ignoredParseFailure();
  }
  const transit = SAMSUNG_POSTPAID_TRANSIT.exec(body);
  if (transit) {
    if (/예정|취소|보류|신청|요청|광\s*고|\d\s*원/u.test(title)) return ignoredParseFailure();
    const [, cardToken, month, total] = transit;
    const amount = amountInWon(total);
    if (!amount) return ignoredParseFailure("INVALID_AMOUNT");
    // 접수 월만 표시되므로 실제 승차일을 추정하지 않고 수신일에 합계를 기록합니다.
    return paymentAtReceivedTime({ context, payment: {
      type: "approval", amountInWon: amount, merchant: `${Number(month)}월접수 후불교통`,
      cardCompany: "삼성", maskedCardToken: cardToken,
    } });
  }
  const lines = bodyLines(body);
  const index = lines.findIndex(line => SAMSUNG_CARD_PATTERN.test(line));
  const card = SAMSUNG_CARD_PATTERN.exec(lines[index] ?? "");
  if (!card || !/\d/u.test(card[1]) || /삼성[\d*xX]/u.test(title) ||
      lines.slice(0, index).some(line => /삼성[\d*xX]|\d\s*원|\d\/\d/u.test(line))) {
    return ignoredParseFailure();
  }
  const amountMatch = SAMSUNG_AMOUNT_LINE_PATTERN.exec(lines[index + 1] ?? "");
  const dateMerchant = SAMSUNG_DATE_MERCHANT_PATTERN.exec(lines[index + 2] ?? "");
  if (!amountMatch || !dateMerchant || INVALID_CARD_MERCHANT.test(dateMerchant[5]) || !validTail(lines.slice(index + 3))) {
    return ignoredParseFailure();
  }
  const cancellation = card[2] !== "승인";
  if (!cancellation && (amountMatch[1].startsWith("-") || body.includes("취소"))) {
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
