import type { AndroidProviderParseResult } from "../../model/androidProviderParser";
import {
  amountInWon,
  bodyLines,
  ignoredParseFailure,
  paymentAtReceivedTime,
  type ProviderParserContext,
} from "../providerParsingSupport";

const PAYBOOC_CARD_INFO_PATTERN = /(.+?)\(([0-9*xX]{4})\)\s*$/u;
const PAYBOOC_SEPARATED_EVENT_PATTERN = /([\d,]+)원\s*(사용|취소)/u;
const PAYBOOC_INLINE_APPROVAL_PATTERN =
  /^(.+?)\s*에서\s*([\d,]+)원\s*사용(?:\s|$).*/u;
const PAYBOOC_INLINE_CANCELLATION_PATTERN =
  /^\[매출취소\]\s*(.+?)\s*에서\s*([\d,]+)원(?:\([^)]*\))?.*/u;

interface PayboocPaymentEvent {
  readonly type: "approval" | "cancellation";
  readonly amount: number;
  readonly merchant: string;
}

function normalizePayboocCardLabel(value: string): string {
  const candidate = value
    .replace(/\([^)]*\)/gu, " ")
    .trim()
    .split(/\s+/u)
    .at(-1)
    ?.trim() ?? "";
  if (candidate.includes("농협")) return "농협";
  if (candidate.includes("비씨") || /BC/iu.test(candidate)) return "비씨";
  if (candidate.includes("국민")) return "국민";
  if (candidate.includes("우리")) return "우리";
  if (candidate.includes("하나")) return "하나";
  if (candidate.includes("신한")) return "신한";
  if (candidate.includes("삼성")) return "삼성";
  if (candidate.includes("현대")) return "현대";
  if (candidate.includes("롯데")) return "롯데";
  return candidate === "" ? "비씨" : candidate;
}

function firstMatch(lines: readonly string[], pattern: RegExp): RegExpExecArray | undefined {
  for (const line of lines) {
    const match = pattern.exec(line);
    if (match !== null) return match;
  }
  return undefined;
}

function payboocEvent(lines: readonly string[]): PayboocPaymentEvent | undefined {
  // 같은 알림의 다른 줄에 사용 내역이 있어도 매출취소를 먼저 판정합니다.
  const cancellation = firstMatch(lines, PAYBOOC_INLINE_CANCELLATION_PATTERN);
  const inline = cancellation ?? firstMatch(lines, PAYBOOC_INLINE_APPROVAL_PATTERN);
  if (inline !== undefined) {
    const amount = amountInWon(inline[2]);
    const merchant = inline[1].trim();
    if (amount === undefined || amount <= 0 || merchant === "") return undefined;
    return { type: cancellation ? "cancellation" : "approval", amount, merchant };
  }

  const amountMatch = firstMatch(lines, PAYBOOC_SEPARATED_EVENT_PATTERN);
  if (amountMatch === undefined) return undefined;
  const merchantLine = lines.find(
    (line) =>
      line.endsWith("에서") &&
      !PAYBOOC_CARD_INFO_PATTERN.test(line) &&
      !PAYBOOC_SEPARATED_EVENT_PATTERN.test(line) &&
      !line.includes("누적금액"),
  );
  if (merchantLine === undefined) return undefined;
  const amount = amountInWon(amountMatch[1]);
  const merchant = merchantLine.slice(0, -"에서".length).trim();
  if (amount === undefined || amount <= 0 || merchant === "") return undefined;
  return {
    type: amountMatch[2] === "취소" ? "cancellation" : "approval",
    amount,
    merchant,
  };
}

export function parsePaybooc(
  context: ProviderParserContext,
): AndroidProviderParseResult {
  const lines = bodyLines(context.body);
  const card = firstMatch(lines, PAYBOOC_CARD_INFO_PATTERN);
  if (card === undefined) return ignoredParseFailure();
  const event = payboocEvent(lines);
  if (event === undefined) return ignoredParseFailure();
  return paymentAtReceivedTime({
    context,
    payment: {
      type: event.type,
      amountInWon: event.amount,
      merchant: event.merchant,
      cardCompany: normalizePayboocCardLabel(card[1]),
      maskedCardToken: card[2],
    },
  });
}
