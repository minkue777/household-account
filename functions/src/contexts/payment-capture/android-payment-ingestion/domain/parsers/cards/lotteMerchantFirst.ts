import type { AndroidProviderParseResult } from "../../model/androidProviderParser";
import { containsSensitiveNotificationContent } from "../../policies/containsSensitiveNotificationContent";
import {
  amountInWon, bodyLines, embeddedOccurrence, ignoredParseFailure, type ProviderParserContext,
} from "../providerParsingSupport";

const LOTTE_TOKEN = /롯데(?:카드)?\s*\(?[\d*xX＊]{4}/u;
const CHARGE_LINE = /^[\d,]+원\s*(?:승인|취소)/mu;
const NON_PAYMENT = /광\s*고|이벤트|거절|거부|실패|예정|미승인|가승인|부분\s*취소|(?:승인|취소)\s*(?:신청|요청)|명세서|청구서/u;
const INVALID_MERCHANT = /^(?:누적|총누적|잔액|알\s*수\s*없음|\[Web발신\]|롯데카드$|카드이용$)|승인|취소|\d\s*원|\d{2}:\d{2}|(?:\.{3}|…)$/u;
const CARD = /^(?:[가-힣A-Za-z*]{2,30}\s+)?롯데(?:카드)?\s*(?:\(([\d*xX]{4})\)|([\d*xX]{4}))$/u;
const CHARGE = /^([\d,]+)원\s*(승인(?:\s*취소)?|취소(?:완료)?)$/u;
const DATE_TIME = /^(?:일시불|(?:\d+개월\s*)?할부)\s*,?\s*(\d{2})\/(\d{2})\s+(\d{2}):(\d{2})$/u;

/** 가맹점·금액·카드·일시를 한 거래로 검증한다. 앞 행을 잘라 일부 거래만 재시도하지 않는다. */
export function parseLotteMerchantFirstMessage(context: ProviderParserContext): AndroidProviderParseResult | undefined {
  if (!LOTTE_TOKEN.test(context.body) || !CHARGE_LINE.test(context.body)) return undefined;
  const body = context.body.replace(/\p{Cf}/gu, "").replace(/＊/gu, "*");
  if (NON_PAYMENT.test(body) || containsSensitiveNotificationContent(body)) return ignoredParseFailure();
  const lines = [...bodyLines(body)];
  const title = context.title.replace(/\p{Cf}/gu, "").replace(/＊/gu, "*").trim();
  if (LOTTE_TOKEN.test(title) || /\d\s*원/u.test(title)) return ignoredParseFailure();
  if (lines[0] === title) lines.shift();
  if (lines[0] === "[Web발신]") lines.shift();
  if (lines.length !== 4 && lines.length !== 5) return ignoredParseFailure();

  const [merchant, charge, holder, at, summary] = lines;
  if (summary) {
    const cumulative = /^(?:총)?누적\s*([\d,]+)원$/u.exec(summary);
    if (!cumulative || amountInWon(cumulative[1]) === undefined) return ignoredParseFailure();
  }
  const card = CARD.exec(holder);
  const maskedCardToken = card?.[1] ?? card?.[2];
  if (!maskedCardToken || !/\d/u.test(maskedCardToken) || /승인|취소/u.test(holder) || !/\p{L}/u.test(merchant) ||
      INVALID_MERCHANT.test(merchant) || LOTTE_TOKEN.test(merchant)) {
    return ignoredParseFailure();
  }
  const match = CHARGE.exec(charge);
  if (!match) return ignoredParseFailure();
  const [, rawAmount, action] = match;
  const amount = amountInWon(rawAmount);
  if (!amount) return ignoredParseFailure("INVALID_AMOUNT");
  const cancellation = action.includes("취소");
  if (title.includes("취소") && !cancellation) return ignoredParseFailure();

  // 취소완료에만 월일 단독 표기를 허용한다. 자정으로 연도를 추론하고 재전송 시각과 무관하게 정오로 기록한다.
  const date = DATE_TIME.exec(at) ?? (action === "취소완료" && /^(\d{2})\/(\d{2})$/u.exec(at));
  if (!date) return ignoredParseFailure();
  const [, month, day, hour, minute] = date;
  const occurred = embeddedOccurrence({ context, month, day, hour: hour ?? "00", minute: minute ?? "00" });
  if (occurred.kind === "failure") return ignoredParseFailure(occurred.code);
  return {
    kind: "Parsed",
    payment: {
      type: cancellation ? "cancellation" : "approval",
      amountInWon: amount,
      merchant, cardCompany: "롯데", maskedCardToken: maskedCardToken.replace(/X/gu, "x"),
      occurredLocalDate: occurred.occurredLocalDate,
      occurredLocalTime: hour ? occurred.occurredLocalTime : "12:00",
      ...(!hour && { timeSource: "dateOnly" as const }),
    },
  };
}
