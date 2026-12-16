import type { AndroidProviderParseResult } from "../../model/androidProviderParser";
import {
  amountInWon, bodyLines, embeddedOccurrence, ignoredParseFailure, type ProviderParserContext,
} from "../providerParsingSupport";

const HEADER = /^현대\s+(?:MY\s+BUSINESS|네이버)\s+승인$/u;
const NON_PAYMENT = /광\s*고|이벤트|거절|거부|실패|예정|미승인|가승인|예비\s*승인|취소|명세서|청구서/u;
const INVALID_MERCHANT = /^(?:누적|잔액|일시불|알\s*수\s*없음|\[Web발신\])|승인|\d\s*원|\d{2}:\d{2}|(?:\.{3}|…)$/u;

export function hasHyundaiCardHeader(body: string): boolean {
  return HEADER.test(body.split("\n", 1)[0]);
}

export function parseHyundai(context: ProviderParserContext): AndroidProviderParseResult {
  if (NON_PAYMENT.test(context.body) || NON_PAYMENT.test(context.title)) return ignoredParseFailure();
  const lines = [...bodyLines(context.body)];
  if (context.title && lines[0] === context.title.replace(/\p{Cf}/gu, "").trim()) lines.shift();
  if (lines[0] === "[Web발신]") lines.shift();
  if (lines.length !== 6) return ignoredParseFailure();

  const [header, holder, charge, at, merchant, summary] = lines;
  const amount = /^([\d,]+)원\s+일시불$/u.exec(charge);
  const date = /^(\d{2})\/(\d{2})\s+(\d{2}):(\d{2})$/u.exec(at);
  const cumulative = /^누적\s*([\d,]+)원$/u.exec(summary);
  if (!HEADER.test(header) || !/^[가-힣]+\*+[가-힣]*$/u.test(holder) || !amount || !date ||
      !cumulative || amountInWon(cumulative[1]) === undefined ||
      INVALID_MERCHANT.test(merchant) || !/\p{L}/u.test(merchant)) return ignoredParseFailure();

  const won = amountInWon(amount[1]);
  if (!won) return ignoredParseFailure("INVALID_AMOUNT");
  const [, month, day, hour, minute] = date;
  const occurred = embeddedOccurrence({ context, month, day, hour, minute });
  if (occurred.kind === "failure") return ignoredParseFailure(occurred.code);

  // 이 문자에는 카드번호가 없습니다. 등록 여부는 본인 카드 정책에서 판단합니다.
  return {
    kind: "Parsed",
    payment: {
      type: "approval",
      amountInWon: won,
      occurredLocalDate: occurred.occurredLocalDate,
      occurredLocalTime: occurred.occurredLocalTime,
      merchant,
      cardCompany: "현대",
    },
  };
}
