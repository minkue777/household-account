import type { AndroidProviderParseResult } from "../../model/androidProviderParser";
import { containsSensitiveNotificationContent } from "../../policies/containsSensitiveNotificationContent";
import {
  amountInWon, bodyLines, embeddedOccurrence, ignoredParseFailure, type ProviderParserContext,
} from "../providerParsingSupport";

const HEADER = /^하나(?:카드)?\(([0-9*xX]{4})\)\s+([가-힣A-Za-z*]{2,30})님$/u;
const SINGLE_LINE = /^하나(?:카드)?([0-9*xX]{4})승인\s+([가-힣A-Za-z]+\*+[가-힣A-Za-z]*)\s+([\d,]+)원\s+일시불\s+(\d{2}\/\d{2}\s+\d{2}:\d{2})\s+(\S(?:.*\S)?)\s+(누적\s*[\d,]+원)$/u;
const NON_PAYMENT = /광\s*고|이벤트|거절|거부|실패|예정|미승인|가승인|예비\s*승인|부분\s*취소|명세서|청구서/u;
const APP_NOTICE = /선결제|(?:결제|카드)\s*대금|결제일\s*출금|납부|쿠폰/u;
const INVALID_MERCHANT =
  /^(?:누적|잔액|일시불|알\s*수\s*없음|\[Web발신\]|\S+카드\([0-9*xX]{4}\))|승인|취소|\d\s*원|\d{2}:\d{2}|(?:\.{3}|…)$/u;

function visibleText(value: string): string {
  return value.replace(/\p{Cf}/gu, "").replace(/＊/gu, "*").trim();
}

export function hasHanaCardHeader(body: string): boolean {
  // 세 행짜리 공통 문자 양식은 금액이 다음 줄에 옵니다.
  return /^하나(?:카드)?(?:\([0-9*xX]{4}\)|[0-9*xX]{4}승인[^\r\n\u2028\u2029]*\d원)/u.test(visibleText(body));
}

function hanaFields(lines: readonly string[]) {
  if (lines.length === 1) {
    const single = SINGLE_LINE.exec(lines[0]);
    if (!single) return;
    const [, token, holder, amount, at, merchant, status] = single;
    if (/누적|잔액/u.test(merchant)) return;
    return { token, holder, amount, at, merchant, status };
  }
  if (lines.length !== 5) return;
  const [header, charge, at, status, merchant] = lines;
  const card = HEADER.exec(header);
  const amount = /^일시불\s+([\d,]+)원$/u.exec(charge);
  if (!card || !amount) return;
  return { token: card[1], holder: card[2], amount: amount[1], at, merchant, status };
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
  const fields = hanaFields(lines);
  if (!fields) return ignoredParseFailure();

  const { token, holder, amount, at, merchant, status } = fields;
  if (!/[가-힣A-Za-z]/u.test(holder)) return ignoredParseFailure();

  // 누적액 표시를 신청한 카드에는 승인 문구 대신 네 번째 줄에 누적액이 옵니다.
  const cumulative = /^누적\s*([\d,]+)원$/u.exec(status);
  const cancelled = /^(?:승인\s*)?취소$/u.test(status);
  if (!cancelled && title.includes("취소")) return ignoredParseFailure();
  if (status !== "승인" && !cancelled && (!cumulative || amountInWon(cumulative[1]) === undefined)) {
    return ignoredParseFailure();
  }
  const date = /^(\d{2})\/(\d{2})\s+(\d{2}):(\d{2})$/u.exec(at);
  return hanaPayment(context, { token, amount, date, merchant, cancelled });
}

// 출처가 하나Pay로 확인된 Android 앱에서만 제목의 금액을 사용합니다.
export function parseHanaPay(context: ProviderParserContext): AndroidProviderParseResult {
  const title = visibleText(context.title);
  if (APP_NOTICE.test(title)) return ignoredParseFailure();
  if (!title.startsWith("(결제")) return parseHana(context);
  const header = /^\(결제(취소)?\)\s+(-?)([\d,]+)원$/u.exec(title);
  const body = visibleText(context.body);
  if (!header || NON_PAYMENT.test(body) || APP_NOTICE.test(body) ||
      containsSensitiveNotificationContent(body)) return ignoredParseFailure();

  const lines = bodyLines(body);
  if (lines.length !== 2 || lines[0] !== title) return ignoredParseFailure();
  const parts = lines[1].split(/\s+\/\s+/u);
  if (parts.length !== 4) return ignoredParseFailure();
  const [first, credit, at, last] = parts;
  const card = /^신용\(일시불,\s*([0-9*xX]{4})\)$/u.exec(credit);
  const cancelled = !!header[1];
  if (!card || cancelled !== (header[2] === "-")) return ignoredParseFailure();

  // 할인취소액과 누적이용금액은 형식 확인에만 쓰며 거래액에 합산하지 않습니다.
  const detail = cancelled ? /^할인취소\s+-([\d,]+)원$/u.exec(first) : /^누적이용금액\s+([\d,]+)원$/u.exec(last);
  if (!detail || amountInWon(detail[1]) === undefined) return ignoredParseFailure();
  const date = /^(\d{2})\.(\d{2})\s+(\d{2}):(\d{2})$/u.exec(at);
  return hanaPayment(context, {
    token: card[1], amount: header[3], date, merchant: cancelled ? last : first, cancelled,
  });
}

function hanaPayment(context: ProviderParserContext, fields: {
  token: string; amount: string; date: RegExpExecArray | null; merchant: string; cancelled: boolean;
}): AndroidProviderParseResult {
  const { token, amount, date, merchant, cancelled } = fields;
  if (!/\d/u.test(token) || !date || hasHanaCardHeader(merchant) ||
      INVALID_MERCHANT.test(merchant) || !/\p{L}/u.test(merchant)) return ignoredParseFailure();
  const won = amountInWon(amount);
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
      maskedCardToken: token,
    },
  };
}
