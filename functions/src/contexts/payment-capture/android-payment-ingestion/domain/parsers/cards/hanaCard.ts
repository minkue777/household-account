import type { AndroidProviderParseResult } from "../../model/androidProviderParser";
import { containsSensitiveNotificationContent } from "../../policies/containsSensitiveNotificationContent";
import {
  amountInWon, bodyLines, embeddedOccurrence, ignoredParseFailure, type ProviderParserContext,
} from "../providerParsingSupport";

const HEADER = /^하나(?:카드)?\(([0-9*xX]{4})\)\s+([가-힣A-Za-z*]{2,30})님$/u;
const NON_PAYMENT = /광\s*고|이벤트|거절|거부|실패|예정|미승인|부분\s*취소|명세서|청구서/u;
const INVALID_MERCHANT =
  /^(?:누적|잔액|일시불|알\s*수\s*없음|\[Web발신\]|\S+카드\([0-9*xX]{4}\))|승인|취소|\d\s*원|\d{2}:\d{2}|(?:\.{3}|…)$/u;

function visibleText(value: string): string {
  return value.replace(/\p{Cf}/gu, "").replace(/＊/gu, "*").trim();
}

export function hasHanaCardHeader(body: string): boolean {
  return /^하나(?:카드)?\([0-9*xX]{4}\)/u.test(visibleText(body));
}

export function parseHana(context: ProviderParserContext): AndroidProviderParseResult {
  const title = visibleText(context.title);
  const body = visibleText(context.body);
  const message = title + "\n" + body;
  if (NON_PAYMENT.test(message) || containsSensitiveNotificationContent(message)) return ignoredParseFailure();
  const lines = [...bodyLines(body)];
  // 문자 발신자나 앱 제목으로 본문에 빠진 카드 정보를 채우지 않습니다.
  if (title && lines[0] === title) lines.shift();
  if (lines[0] === "[Web발신]") lines.shift();
  if (lines.length !== 5) return ignoredParseFailure();

  const [header, charge, at, status, merchant] = lines;
  const card = HEADER.exec(header);
  const amount = /^일시불\s+([\d,]+)원$/u.exec(charge);
  const date = /^(\d{2})\/(\d{2})\s+(\d{2}):(\d{2})$/u.exec(at);
  if (!card || !/\d/u.test(card[1]) || !/[가-힣A-Za-z]/u.test(card[2]) || !amount || !date ||
      hasHanaCardHeader(merchant) || INVALID_MERCHANT.test(merchant) || !/\p{L}/u.test(merchant)) {
    return ignoredParseFailure();
  }

  // 누적액 표시를 신청한 카드에는 승인 문구 대신 네 번째 줄에 누적액이 옵니다.
  const cumulative = /^누적\s*([\d,]+)원$/u.exec(status);
  const cancelled = /^(?:승인\s*)?취소$/u.test(status);
  if (!cancelled && title.includes("취소")) return ignoredParseFailure();
  if (status !== "승인" && !cancelled && (!cumulative || amountInWon(cumulative[1]) === undefined)) {
    return ignoredParseFailure();
  }
  const won = amountInWon(amount[1]);
  if (!won) return ignoredParseFailure("INVALID_AMOUNT");
  const [, month, day, hour, minute] = date;
  const occurred = embeddedOccurrence({ context, month, day, hour, minute });
  if (occurred.kind === "failure") return ignoredParseFailure(occurred.code);
  return {
    kind: "Parsed",
    payment: {
      type: cancelled ? "cancellation" : "approval",
      amountInWon: won,
      occurredLocalDate: occurred.occurredLocalDate,
      occurredLocalTime: occurred.occurredLocalTime,
      merchant,
      cardCompany: "하나",
      maskedCardToken: card[1],
    },
  };
}
