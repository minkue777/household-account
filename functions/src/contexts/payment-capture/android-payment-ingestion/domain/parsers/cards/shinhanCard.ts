import type { AndroidProviderParseResult } from "../../model/androidProviderParser";
import {
  amountInWon, bodyLines, embeddedOccurrence, ignoredParseFailure, type ProviderParserContext,
} from "../providerParsingSupport";

const APPROVAL = /^신한카드\(([\dxX*]{4})\)승인 +[가-힣]+\*+[가-힣]* +([\d,]+)원\(일시불\) *(\d{2})\/(\d{2}) +(\d{2}):(\d{2}) +(.+?) +누적 *([\d,]+)원$/u;

export function parseShinhanAlert(context: ProviderParserContext): AndroidProviderParseResult {
  const lines = [...bodyLines(context.body)];
  if (lines[0] === context.title.replace(/\p{Cf}/gu, "").trim()) lines.shift();
  if (lines[0] === "[Web발신]") lines.shift();
  const match = lines.length === 1 && APPROVAL.exec(lines[0]);
  if (!match || /취소|예정|거절|가승인|광\s*고|이벤트|명세서|청구서/u.test(context.body)) return ignoredParseFailure();
  const [, token, price, month, day, hour, minute, merchant, cumulative] = match;
  const amount = amountInWon(price);
  if (!amount || amountInWon(cumulative) === undefined || !/\d/u.test(token) ||
      !/\p{L}/u.test(merchant) || /알\s*수\s*없음|누적|잔액|승인|\d\s*원|\d{2}:\d{2}|(?:\.{3}|…)$/u.test(merchant)) {
    return ignoredParseFailure();
  }
  const occurred = embeddedOccurrence({ context, month, day, hour, minute });
  if (occurred.kind === "failure") return ignoredParseFailure(occurred.code);
  return { kind: "Parsed", payment: {
    type: "approval", amountInWon: amount, merchant, cardCompany: "신한", maskedCardToken: token,
    occurredLocalDate: occurred.occurredLocalDate, occurredLocalTime: occurred.occurredLocalTime,
  } };
}
