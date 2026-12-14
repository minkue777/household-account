import type { AndroidProviderParseResult } from "../../model/androidProviderParser";
import {
  amountInWon,
  bodyLines,
  embeddedOccurrence,
  ignoredParseFailure,
  type ProviderParserContext,
} from "../providerParsingSupport";

const NH_KEYWORD_PATTERN = /NH카드/u;
const NH_APPROVAL_PATTERN = /승인(취소)?/u;
const NH_CARD_SECTION_PATTERN = /NH카드\s*([^\n]*?)\s*승인/u;
const NH_CARD_TOKEN_PATTERN = /[0-9xX*＊]{4}/u;
const NH_AMOUNT_PATTERN = /([\d,]+)원/u;
const NH_DATE_TIME_PATTERN = /(\d{1,2})\/(\d{1,2})\s+(\d{2}):(\d{2})/u;

function isNhSummary(line: string): boolean {
  return line.startsWith("잔액") || line.startsWith("총누적") || line.startsWith("총 사용");
}

function nhAmount(lines: readonly string[]): number | undefined {
  for (const line of lines) {
    if (isNhSummary(line)) continue;
    const match = NH_AMOUNT_PATTERN.exec(line);
    if (match !== null) return amountInWon(match[1]);
  }
  return undefined;
}

function nhCardToken(body: string): string | undefined {
  const section = NH_CARD_SECTION_PATTERN.exec(body)?.[1] ?? "";
  if (section.trim() === "") return undefined;
  const token = NH_CARD_TOKEN_PATTERN.exec(section.replace(/\s+/gu, ""))?.[0];
  return token?.replace(/＊/gu, "*").replace(/X/gu, "x");
}

function nhMerchant(lines: readonly string[], dateValue: string): string {
  for (let index = 0; index < lines.length - 1; index += 1) {
    if (!lines[index].includes(dateValue)) continue;
    const candidate = lines[index + 1];
    if (!isNhSummary(candidate) && !NH_AMOUNT_PATTERN.test(candidate)) {
      return candidate;
    }
  }
  return "알수없음";
}

export function parseNh(context: ProviderParserContext): AndroidProviderParseResult {
  if (
    !NH_KEYWORD_PATTERN.test(context.body) ||
    !NH_APPROVAL_PATTERN.test(context.body)
  ) {
    return ignoredParseFailure();
  }
  const lines = bodyLines(context.body);
  const amount = nhAmount(lines);
  const dateTime = NH_DATE_TIME_PATTERN.exec(context.body);
  if (amount === undefined || dateTime === null) return ignoredParseFailure();
  const [, month, day, hour, minute] = dateTime;
  const occurred = embeddedOccurrence({ context, month, day, hour, minute });
  if (occurred.kind === "failure") return ignoredParseFailure(occurred.code);
  const token = nhCardToken(context.body);
  return {
    kind: "Parsed",
    payment: {
      type: context.body.includes("승인취소") ? "cancellation" : "approval",
      amountInWon: amount,
      occurredLocalDate: occurred.occurredLocalDate,
      occurredLocalTime: occurred.occurredLocalTime,
      merchant: nhMerchant(lines, `${month}/${day}`),
      cardCompany: "농협",
      ...(token === undefined ? {} : { maskedCardToken: token }),
    },
  };
}
