import type { AndroidProviderParseResult } from "../../model/androidProviderParser";
import { CARD_SUMMARY, INVALID_CARD_MERCHANT } from "./standardCardMessage";
import {
  amountInWon,
  bodyLines,
  embeddedOccurrence,
  ignoredParseFailure,
  type ProviderParserContext,
} from "../providerParsingSupport";

const HEADER = /^(?:\[Web발신\]\s*)?NH카드\s*(?:\(([0-9xX*]{4})\)|([0-9xX*]{4}))\s*승인(\s*취소)?(?:\s+[가-힣]+\*+[가-힣]*)?$/u;
const HOLDER = /^[가-힣]+\*+[가-힣]*$/u;
const AMOUNT = /^([\d,]+)원(?:\s*(?:일시불|체크|(?:\d{1,2}개월\s*)?할부))?$/u;
const AT = /^(\d{1,2})\/(\d{1,2})\s+(\d{2}):(\d{2})(?:\s+(.+))?$/u;

export function parseNh(context: ProviderParserContext): AndroidProviderParseResult {
  const { body } = context;
  if (!body.includes("NH카드") || /광\s*고|거절|거부|실패|예정|미승인|부분\s*취소/u.test(body)) {
    return ignoredParseFailure();
  }
  // NH Pay에서는 제목 한 줄이 카드번호와 승인 동작을 모두 담을 수 있습니다.
  const lines = bodyLines(body);
  const headerIndex = lines.findIndex(line => HEADER.test(line));
  const card = HEADER.exec(lines[headerIndex] ?? "");
  if (!card || (!card[3] && body.includes("취소")) ||
      lines.slice(0, headerIndex).some(line => /NH카드\s*\(?[\d*xX]|\d\s*원|\d\/\d/u.test(line))) {
    return ignoredParseFailure();
  }
  const token = (card[1] ?? card[2]).replace(/X/gu, "x");
  if (!/\d/u.test(token)) return ignoredParseFailure();

  const index = headerIndex + (HOLDER.test(lines[headerIndex + 1] ?? "") ? 2 : 1);
  const amountMatch = AMOUNT.exec(lines[index] ?? "");
  const dateTime = AT.exec(lines[index + 1] ?? "");
  if (!amountMatch || !dateTime) return ignoredParseFailure();
  const amount = amountInWon(amountMatch[1]);
  if (!amount) return ignoredParseFailure("INVALID_AMOUNT");
  const merchant = dateTime[5] ?? lines[index + 2];
  const tail = lines.slice(index + (dateTime[5] ? 2 : 3));
  if (!merchant || INVALID_CARD_MERCHANT.test(merchant) || tail.length > 1 || tail.some(line => !CARD_SUMMARY.test(line))) {
    return ignoredParseFailure();
  }
  const [, month, day, hour, minute] = dateTime;
  const occurred = embeddedOccurrence({ context, month, day, hour, minute });
  if (occurred.kind === "failure") return ignoredParseFailure(occurred.code);
  return {
    kind: "Parsed",
    payment: {
      type: card[3] ? "cancellation" : "approval",
      amountInWon: amount,
      occurredLocalDate: occurred.occurredLocalDate,
      occurredLocalTime: occurred.occurredLocalTime,
      merchant,
      cardCompany: "농협",
      maskedCardToken: token,
    },
  };
}
