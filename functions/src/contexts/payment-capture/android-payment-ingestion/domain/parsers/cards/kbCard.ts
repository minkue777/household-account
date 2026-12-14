import type { AndroidProviderParseResult } from "../../model/androidProviderParser";
import {
  amountInWon,
  bodyLines,
  embeddedOccurrence,
  ignoredParseFailure,
  paymentAtReceivedTime,
  receivedLocalTime,
  type ProviderParserContext,
} from "../providerParsingSupport";

const KB_CARD_PATTERN =
  /KB국민(?:카드)?(?:신용|체크)?\s*\(?([0-9*xX＊]{4})\)?\s*(승인|취소)?/u;
const KB_DETAIL_AMOUNT_PATTERN = /([\d,]+)원\s*(?:일시불|할부)?/u;
const KB_DATE_TIME_PATTERN = /(\d{2})\/(\d{2})\s+(\d{2}):(\d{2})/u;
const KB_SUMMARY_PATTERN =
  /([\d,]+)원\s+(\d{2})\/(\d{2})(?:\s+(\d{2}):(\d{2}))?/u;
const KB_SALES_CANCELLATION_PATTERN =
  /(?:^|\n)\[KB국민카드\]\s+([0-9*xX＊]{4})\s+\S+님\s+(.+?)\s+(\d{2})\/(\d{2})\s+이용건\s+(\d{2})\/(\d{2})\s+전체취소\(-([0-9]+(?:,[0-9]{3})*)원\)\s*$/u;
const KB_POSTPAID_TRANSIT_PATTERN =
  /(?:^|\n)KB국민카드\s+(후불교통\((?:신용|체크)\))\s+([1-9][0-9]*)건\s+([0-9]+(?:,[0-9]{3})*)원\s+(\d{2})\/(\d{2})\s+결제예정\s*$/u;

function normalizeKbMerchant(value: string): string | undefined {
  const normalized = value
    .replace(/\s*(?:총)?누적(?:금액)?\s*[\d,]*원?.*$/u, "")
    .replace(/\s*(승인|취소|사용)\s*$/u, "")
    .trim();
  if (normalized === "" || normalized.startsWith("누적")) return undefined;
  if (/^[\d,\s/:원]+$/u.test(normalized)) return undefined;
  if (/^(신용|체크)\s+\d{4}.*$/u.test(normalized)) return undefined;
  return normalized;
}

function kbPaymentType(
  explicitAction: string | undefined,
  body: string,
): "approval" | "cancellation" {
  return explicitAction === "취소" || /(?:승인|사용)\s*취소/u.test(body)
    ? "cancellation"
    : "approval";
}

function kbMerchantAfter(
  lines: readonly string[],
  startIndex: number,
): string {
  for (let index = startIndex; index < lines.length; index += 1) {
    const merchant = normalizeKbMerchant(lines[index]);
    if (merchant !== undefined) return merchant;
  }
  return "알수없음";
}

function kbMerchantAtDate(
  lines: readonly string[],
  dateValue: string,
): string {
  const markerIndex = lines.findIndex((line) => line.includes(dateValue));
  if (markerIndex < 0) return "알수없음";

  const markerLine = lines[markerIndex];
  const dateOffset = markerLine.indexOf(dateValue);
  const inlineMerchant = normalizeKbMerchant(
    markerLine.slice(dateOffset + dateValue.length),
  );
  return inlineMerchant ?? kbMerchantAfter(lines, markerIndex + 1);
}

export function parseKb(context: ProviderParserContext): AndroidProviderParseResult {
  const transit = KB_POSTPAID_TRANSIT_PATTERN.exec(context.body);
  if (transit !== null) {
    const [, label, count, rawAmount, month, day] = transit;
    const amount = amountInWon(rawAmount);
    if (amount === undefined || amount === 0 || !Number.isSafeInteger(Number(count))) {
      return ignoredParseFailure("INVALID_AMOUNT");
    }
    const dueDate = embeddedOccurrence({ context, month, day, hour: "00", minute: "00" });
    if (dueDate.kind === "failure") return ignoredParseFailure(dueDate.code);
    // 이용 월은 없고 결제예정일만 있으므로 수신일에 합계 한 건을 기록합니다.
    return paymentAtReceivedTime({ context, payment: {
      type: "approval", amountInWon: amount, merchant: `${label} ${count}건`, cardCompany: "국민",
    } });
  }
  const salesCancellation = KB_SALES_CANCELLATION_PATTERN.exec(context.body);
  if (salesCancellation !== null) {
    const [, cardToken, merchant, approvalMonth, approvalDay, month, day, rawAmount] = salesCancellation;
    const amount = amountInWon(rawAmount);
    const received = receivedLocalTime(context);
    if (amount === undefined || amount === 0) return ignoredParseFailure("INVALID_AMOUNT");
    if (received === undefined) return ignoredParseFailure("INVALID_CLOCK");
    const time = { context, hour: received.localTime.slice(0, 2), minute: received.localTime.slice(3, 5) };
    const approval = embeddedOccurrence({ ...time, month: approvalMonth, day: approvalDay });
    const cancellation = embeddedOccurrence({ ...time, month, day });
    if (approval.kind === "failure") return ignoredParseFailure(approval.code);
    if (cancellation.kind === "failure") return ignoredParseFailure(cancellation.code);
    // 이용일과 취소일이 함께 오며 시각은 없으므로, 취소일에 수신 시각을 결합합니다.
    return {
      kind: "Parsed",
      payment: {
        type: "cancellation",
        amountInWon: amount,
        occurredLocalDate: cancellation.occurredLocalDate,
        occurredLocalTime: cancellation.occurredLocalTime,
        merchant: merchant.trim(),
        cardCompany: "국민",
        maskedCardToken: cardToken,
        timeSource: received.timeSource,
      },
    };
  }
  const card = KB_CARD_PATTERN.exec(context.body);
  if (card === null) return ignoredParseFailure();
  const lines = bodyLines(context.body);

  const dateTime = KB_DATE_TIME_PATTERN.exec(context.body);
  const detailAmount = KB_DETAIL_AMOUNT_PATTERN.exec(context.body);
  if (dateTime !== null && detailAmount !== null) {
    const amount = amountInWon(detailAmount[1]);
    const [, month, day, hour, minute] = dateTime;
    const occurred = embeddedOccurrence({ context, month, day, hour, minute });
    if (amount === undefined || occurred.kind === "failure") {
      return ignoredParseFailure(
        occurred.kind === "failure" ? occurred.code : "INVALID_AMOUNT",
      );
    }
    return {
      kind: "Parsed",
      payment: {
        type: kbPaymentType(card[2], context.body),
        amountInWon: amount,
        occurredLocalDate: occurred.occurredLocalDate,
        occurredLocalTime: occurred.occurredLocalTime,
        merchant: kbMerchantAtDate(lines, dateTime[0]),
        cardCompany: "국민",
        maskedCardToken: card[1],
      },
    };
  }

  const summaryLine = lines.find((line) => KB_SUMMARY_PATTERN.test(line));
  const summary = summaryLine === undefined ? null : KB_SUMMARY_PATTERN.exec(summaryLine);
  if (summary === null) return ignoredParseFailure();
  const amount = amountInWon(summary[1]);
  const received = receivedLocalTime(context);
  if (amount === undefined || received === undefined) {
    return ignoredParseFailure(
      amount === undefined ? "INVALID_AMOUNT" : "INVALID_CLOCK",
    );
  }
  const hasTime = summary[4] !== undefined && summary[4] !== "";
  const usePostedAt = !hasTime && Boolean(context.postedAt?.trim());
  const time = hasTime ? `${summary[4]}:${summary[5]}` : usePostedAt ? received.localTime : "00:00";
  const occurred = embeddedOccurrence({
    context,
    month: summary[2],
    day: summary[3],
    hour: time.slice(0, 2),
    minute: time.slice(3, 5),
  });
  if (occurred.kind === "failure") return ignoredParseFailure(occurred.code);
  return {
    kind: "Parsed",
    payment: {
      type: kbPaymentType(card[2], context.body),
      amountInWon: amount,
      occurredLocalDate: occurred.occurredLocalDate,
      occurredLocalTime: time,
      merchant: kbMerchantAtDate(lines, summary[0]),
      cardCompany: "국민",
      maskedCardToken: card[1],
      ...(usePostedAt ? { timeSource: "postedAt" as const } : {}),
    },
  };
}
