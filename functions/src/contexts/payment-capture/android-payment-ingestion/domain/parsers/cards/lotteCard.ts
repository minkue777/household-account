import type { AndroidProviderParseResult } from "../../model/androidProviderParser";
import {
  amountInWon,
  bodyLines,
  embeddedOccurrence,
  ignoredParseFailure,
  receivedLocalTime,
  type ProviderParserContext,
} from "../providerParsingSupport";

const LOTTE_AMOUNT_PATTERN = /([\d,]+)원\s*(승인|취소)/u;
const LOTTE_CARD_TOKEN_PATTERN =
  /롯데(?:카드)?\s*\(?([0-9*xX＊]{4})\)?/u;
const LOTTE_INSTALLMENT_DATE_PATTERN =
  /(?:일시불|(?:(?:\d+개월\s*)?할부))\s*,?\s*(\d{2})\/(\d{2})\s+(\d{2}):(\d{2})/u;
const LOTTE_MONTHLY_TRANSIT_HEADER_PATTERN = /^\[롯데카드\]$/u;
const LOTTE_MONTHLY_TRANSIT_HOLDER_PATTERN =
  /^[가-힣＊*]+님\s+(\d{1,2})월\s+이용$/u;
const LOTTE_MONTHLY_TRANSIT_DETAIL_PATTERN =
  /^(.+?)\s+(\d+)건\s+([\d,]+)원\s+승인$/u;

function normalizeLotteMerchant(value: string): string | undefined {
  if (value === "" || value === "카드이용" || value === "롯데카드") {
    return undefined;
  }
  if (/^\d+일\s*전$/u.test(value)) return undefined;
  if (LOTTE_AMOUNT_PATTERN.test(value)) return undefined;
  if (LOTTE_CARD_TOKEN_PATTERN.test(value)) return undefined;
  if (LOTTE_INSTALLMENT_DATE_PATTERN.test(value)) return undefined;
  return value;
}

export function parseLotte(context: ProviderParserContext): AndroidProviderParseResult {
  const lines = bodyLines(context.body);
  const monthlyTransitHeader = lines.findIndex((line) =>
    LOTTE_MONTHLY_TRANSIT_HEADER_PATTERN.test(line),
  );
  if (monthlyTransitHeader >= 0) {
    const holder = LOTTE_MONTHLY_TRANSIT_HOLDER_PATTERN.exec(
      lines[monthlyTransitHeader + 1] ?? "",
    );
    const detail = LOTTE_MONTHLY_TRANSIT_DETAIL_PATTERN.exec(
      lines[monthlyTransitHeader + 2] ?? "",
    );
    const received = receivedLocalTime(context);
    if (holder === null || detail === null || received === undefined) {
      return ignoredParseFailure("INVALID_LOTTE_TRANSIT_SUMMARY");
    }
    const declaredMonth = Number(holder[1]);
    const receivedYear = Number(received.localDate.slice(0, 4));
    const receivedMonth = Number(received.localDate.slice(5, 7));
    const declaredYear =
      declaredMonth > receivedMonth ? receivedYear - 1 : receivedYear;
    const lastDay = new Date(
      Date.UTC(declaredYear, declaredMonth, 0),
    ).getUTCDate();
    const occurred = embeddedOccurrence({
      context,
      month: String(declaredMonth),
      day: String(lastDay),
      hour: received.localTime.slice(0, 2),
      minute: received.localTime.slice(3, 5),
    });
    const amount = amountInWon(detail[3]);
    if (
      amount === undefined ||
      declaredMonth < 1 ||
      declaredMonth > 12 ||
      occurred.kind === "failure"
    ) {
      return ignoredParseFailure(
        occurred.kind === "failure" ? occurred.code : "INVALID_AMOUNT",
      );
    }
    return {
      kind: "Parsed",
      payment: {
        type: "approval",
        amountInWon: amount,
        occurredLocalDate: occurred.occurredLocalDate,
        occurredLocalTime: occurred.occurredLocalTime,
        merchant: `${detail[1].trim()} ${detail[2]}건`,
        cardCompany: "롯데",
        timeSource: received.timeSource,
      },
    };
  }
  const amountIndex = lines.findIndex((line) => LOTTE_AMOUNT_PATTERN.test(line));
  if (amountIndex < 0) return ignoredParseFailure();
  const amountMatch = LOTTE_AMOUNT_PATTERN.exec(lines[amountIndex]);
  const cardLine = lines.find((line) => LOTTE_CARD_TOKEN_PATTERN.test(line));
  const dateLine = lines.find((line) => LOTTE_INSTALLMENT_DATE_PATTERN.test(line));
  const card = cardLine === undefined ? null : LOTTE_CARD_TOKEN_PATTERN.exec(cardLine);
  const dateTime = dateLine === undefined ? null : LOTTE_INSTALLMENT_DATE_PATTERN.exec(dateLine);
  if (amountMatch === null || card === null || dateTime === null) {
    return ignoredParseFailure();
  }
  const amount = amountInWon(amountMatch[1]);
  const [, month, day, hour, minute] = dateTime;
  const occurred = embeddedOccurrence({ context, month, day, hour, minute });
  if (amount === undefined || occurred.kind === "failure") {
    return ignoredParseFailure(
      occurred.kind === "failure" ? occurred.code : "INVALID_AMOUNT",
    );
  }
  let merchant = "알수없음";
  for (let index = amountIndex - 1; index >= 0; index -= 1) {
    const candidate = normalizeLotteMerchant(lines[index]);
    if (candidate !== undefined) {
      merchant = candidate;
      break;
    }
  }
  return {
    kind: "Parsed",
    payment: {
      type: amountMatch[2] === "취소" ? "cancellation" : "approval",
      amountInWon: amount,
      occurredLocalDate: occurred.occurredLocalDate,
      occurredLocalTime: occurred.occurredLocalTime,
      merchant,
      cardCompany: "롯데",
      maskedCardToken: card[1].replace(/＊/gu, "*").replace(/X/gu, "x"),
    },
  };
}
