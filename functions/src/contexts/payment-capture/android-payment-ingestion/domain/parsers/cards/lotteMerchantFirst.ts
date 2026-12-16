import type { AndroidProviderParseResult } from "../../model/androidProviderParser";
import { containsSensitiveNotificationContent } from "../../policies/containsSensitiveNotificationContent";
import {
  amountInWon, bodyLines, embeddedOccurrence, ignoredParseFailure, type ProviderParserContext,
} from "../providerParsingSupport";

const LOTTE_TOKEN = /롯데(?:카드)?(?:법인)?\s*\(?[\d*xX＊]{4}/u;
const CHARGE_LINE = /^(?:[\d,]+원\s*(?:\(\d+건\)|승인|취소)|(?:USD|KRW)\s)/mu;
const NON_PAYMENT = /광\s*고|이벤트|거절|거부|실패|예정|미승인|가승인|부분\s*취소|(?:승인|취소)\s*(?:신청|요청)|명세서|청구서/u;
const INVALID_MERCHANT = /^(?:누적|총누적|잔액|알\s*수\s*없음|\[Web발신\]|롯데카드$|카드이용$)|승인|취소|\d\s*원|\d{2}:\d{2}|(?:\.{3}|…)$/u;
const CARD = /^(?:[가-힣A-Za-z*]{2,30}\s+)?롯데(?:카드|법인)?\s*(?:\(([\d*xX]{4})\)|([\d*xX]{4}))$/u;
const FOREIGN = /^(USD|KRW)\s+((?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?)\s+해외승인$/u;
const DOMESTIC = /^([\d,]+)원\s*(승인(?:\s*취소)?|취소|취소완료|\(1건\)\s*승인)$/u;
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
  const foreign = FOREIGN.exec(charge);
  const domestic = DOMESTIC.exec(charge);
  const rawAmount = foreign?.[2] ?? domestic?.[1];
  if (!rawAmount) return ignoredParseFailure();
  const action = domestic?.[2] ?? "해외승인";
  const cancellation = action.includes("취소");
  if (title.includes("취소") && !cancellation) return ignoredParseFailure();
  const autopay = action.startsWith("(1건)");
  if (autopay && !merchant.endsWith("자동이체")) return ignoredParseFailure();

  // 날짜만 있으면 당일 오전 수신도 같은 연도로 추론하기 위해 자정을 사용하고, 재전송 시각과 무관하게 정오로 기록한다.
  const date = DATE_TIME.exec(at) ?? ((autopay || action === "취소완료") && /^(\d{2})\/(\d{2})$/u.exec(at));
  if (!date) return ignoredParseFailure();
  const [, month, day, hour, minute] = date;
  const occurred = embeddedOccurrence({ context, month, day, hour: hour ?? "00", minute: minute ?? "00" });
  if (occurred.kind === "failure") return ignoredParseFailure(occurred.code);
  const payment = {
    type: cancellation ? "cancellation" : "approval",
    merchant, cardCompany: "롯데", maskedCardToken: maskedCardToken.replace(/X/gu, "x"),
    occurredLocalDate: occurred.occurredLocalDate,
    occurredLocalTime: hour ? occurred.occurredLocalTime : "12:00",
    ...(!hour && { timeSource: "dateOnly" as const }),
  } as const;

  if (foreign?.[1] === "USD") {
    const amount = Number(rawAmount.replace(/,/gu, ""));
    if (amount <= 0 || Math.round(amount * 100) > 2_147_483_647) return ignoredParseFailure("INVALID_AMOUNT");
    return { kind: "Parsed", foreignCurrencyPayment: { ...payment, currency: "USD", amount } };
  }
  const amount = amountInWon(rawAmount);
  if (!amount) return ignoredParseFailure("INVALID_AMOUNT");
  return { kind: "Parsed", payment: { ...payment, amountInWon: amount } };
}
