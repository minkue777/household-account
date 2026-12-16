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
  /(?:^|\n)KB국민(?:카드)?(신용|체크)?[ \t]*(?:\(([0-9*xX]{4})\)|([0-9*xX]{4}))[ \t]*(승인취소|승인|취소)?(?=\s|$)/u;
const KB_CHARGE = /^([\d,]+)원(?:[ \t]*(?:일시불|(?:\d+개월\s*)?할부))?\s+(\d{2})\/(\d{2})\s+(\d{2}):(\d{2})\s+([^\n]+)$/u;
const KB_SUMMARY = /^([\d,]+)원[ \t]+(\d{2})\/(\d{2})\s+([^\n]+)$/u;
const KB_CHECK = /^(\d{2})\/(\d{2})\s+(\d{2}):(\d{2})\s+([\d,]+)원\s+([^\n]+?)\s+사용$/u;
const KB_SALES_CANCELLATION_PATTERN =
  /(?:^|\n)\[KB국민카드\]\s+([0-9*xX＊]{4})\s+\S+님\s+(.+?)\s+(\d{2})\/(\d{2})\s+이용건\s+(\d{2})\/(\d{2})\s+전체취소\(-([0-9]+(?:,[0-9]{3})*)원\)\s*$/u;
const KB_POSTPAID_TRANSIT_PATTERN =
  /(?:^|\n)KB국민카드\s+(후불교통\((?:신용|체크)\))\s+([1-9][0-9]*)건\s+([0-9]+(?:,[0-9]{3})*)원\s+(\d{2})\/(\d{2})\s+결제예정\s*$/u;

function kbReceipt(detail: string, check: boolean) {
  if (check) {
    const fields = KB_CHECK.exec(detail);
    if (!fields) return undefined;
    const [, month, day, hour, minute, amount, merchant] = fields;
    return { amount, month, day, hour, minute, merchant };
  }
  const charge = KB_CHARGE.exec(detail);
  if (charge) {
    const [, amount, month, day, hour, minute, merchant] = charge;
    return { amount, month, day, hour, minute, merchant };
  }
  const summary = KB_SUMMARY.exec(detail);
  if (!summary) return undefined;
  const [, amount, month, day, merchant] = summary;
  return { amount, month, day, merchant };
}

export function parseKb(context: ProviderParserContext): AndroidProviderParseResult {
  if (!context.body.includes("KB국민") || /거절|거부|실패|미승인|부분\s*취소/u.test(context.body)) {
    return ignoredParseFailure();
  }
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
    if (!/\d/u.test(cardToken)) return ignoredParseFailure();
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
  if (!card || /예정|누적|취소|\d\s*원|[0-9*xX]{4}\s*승인/u.test(context.body.slice(0, card.index))) {
    return ignoredParseFailure();
  }
  const token = card[2] ?? card[3];
  if (!/\d/u.test(token)) return ignoredParseFailure();

  const lines = [...bodyLines(context.body.slice(card.index + card[0].length))];
  // 제휴 카드명이 별도 승인 헤더로 붙어도 첫 카드의 단일 거래만 해석합니다.
  if (/^\S+카드\s+[0-9*xX]{4}\s+승인$/u.test(lines[0])) lines.shift();
  const receipt = lines.join("\n").replace(/^[가-힣]+\*+[가-힣]*님?\s+/u, "");
  const cumulative = /\s*(?:총)?누적(?:금액)?\s*([\d,]+)원$/u.exec(receipt);
  if (cumulative && amountInWon(cumulative[1]) === undefined) return ignoredParseFailure();
  const detail = cumulative ? receipt.slice(0, cumulative.index) : receipt;
  const action = card[4];
  if (!action && card[1] !== "체크") return ignoredParseFailure();
  const fields = kbReceipt(detail, !action);
  if (!fields) return ignoredParseFailure();
  const { merchant, month, day, hour, minute } = fields;
  // 동작은 카드 헤더에서만 읽습니다. 가맹점명 안의 '승인'이나 '취소'는 상태가 아닙니다.
  if (!/\p{L}/u.test(merchant) || /^(?:승인|취소|승인취소|누적|잔액)$|\d\s*원|\d[/:]\d|(?:…|\.{3})$|^(?:국민|삼성|현대|우리|신한|롯데|하나|NH|BC)(?:카드)?[0-9*xX]{4}$/u.test(merchant)) {
    return ignoredParseFailure();
  }
  const amount = amountInWon(fields.amount);
  if (!amount) return ignoredParseFailure("INVALID_AMOUNT");
  const usePostedAt = !hour && Boolean(context.postedAt?.trim());
  const time = usePostedAt ? receivedLocalTime(context)?.localTime : "00:00";
  if (!time) return ignoredParseFailure("INVALID_CLOCK");
  const occurred = embeddedOccurrence({
    context, month, day,
    hour: hour ?? time.slice(0, 2),
    minute: minute ?? time.slice(3, 5),
  });
  if (occurred.kind === "failure") return ignoredParseFailure(occurred.code);
  return {
    kind: "Parsed",
    payment: {
      type: action?.endsWith("취소") ? "cancellation" : "approval",
      amountInWon: amount,
      occurredLocalDate: occurred.occurredLocalDate,
      occurredLocalTime: occurred.occurredLocalTime,
      merchant,
      cardCompany: "국민",
      maskedCardToken: token,
      ...(usePostedAt ? { timeSource: "postedAt" as const } : {}),
    },
  };
}
