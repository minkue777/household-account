import type { AndroidProviderParseResult } from "../../model/androidProviderParser";
import { bodyLines, embeddedOccurrence, ignoredParseFailure, type ProviderParserContext } from "../providerParsingSupport";

const HEADER = /^(삼성|신한|국민|현대|롯데|하나|우리|BC|NH(?:농협)?카드|NH)([0-9＊*xX-]*)(승인취소|취소|승인)(?:\s|$)/u;
export const CARD_SUMMARY = /^(?:총누적|누적|총\s*사용|잔액)(?:금액)?\s*[\d,]+원$/u;
export const INVALID_CARD_MERCHANT = /^(?:누적|총누적|잔액|총\s*사용|알\s*수\s*없음)|승인|취소|\d\s*원|\d:\d|\d\/\d|(?:\.{3}|…)$/u;

export function standardCardHeaderFailure(line: string): string | undefined {
  if (HEADER.test(line)) return undefined;
  const issuer = /^([^\s\d*xX-]*?)[\d*xX-]+승인/u.exec(line)?.[1];
  if (issuer === undefined) return undefined;
  return issuer ? "UNSUPPORTED_CARD_COMPANY" : "CARD_COMPANY_REQUIRED";
}

// 카드사별 앱 형식과 별개로 여러 카드사가 공유하는 승인 문자 형식입니다.
export function parseStandardCardMessage(context: ProviderParserContext): AndroidProviderParseResult | undefined {
  const lines = bodyLines(context.body);
  const header = HEADER.exec(lines[0] ?? "");
  if (!header || lines[0] === context.title) return undefined;
  // 전용 형식이 거부한 취소 신청·중복 동작을 일반 승인 문자로 다시 해석하지 않습니다.
  if (/승인|취소|예정|보류|거절|신청|요청/u.test(lines[0].slice(header[0].length))) return ignoredParseFailure();
  const [, issuer, token, action] = header;
  const nh = issuer.startsWith("NH");
  const index = nh && /^[가-힣]{0,4}[＊*][가-힣]{0,4}$/u.test(lines[1] ?? "") ? 2 : 1;
  const value = /^(\S+)원(?:\s+(?:일시불|체크|(?:\d+개월\s*)?할부))?$/u.exec(lines[index] ?? "");
  const time = /^(\d{1,2})\/(\d{1,2})\s+(\d{1,2}):(\d{2})(?:\s+(.+))?$/u.exec(lines[index + 1] ?? "");
  if (!value || !time) return undefined;

  const cancellation = action.endsWith("취소");
  const number = value[1].replace(/,/gu, "");
  if (!Number.isFinite(Number(number))) return ignoredParseFailure("AMOUNT_NOT_FINITE");
  if (!/^-?(?:\d+|\d{1,3}(?:,\d{3})+)$/u.test(value[1])) return ignoredParseFailure("UNSUPPORTED_MESSAGE");
  const amount = cancellation && issuer === "삼성" ? Math.abs(Number(number)) : Number(number);
  if (amount <= 0) return ignoredParseFailure("AMOUNT_NOT_POSITIVE");
  if (!Number.isSafeInteger(amount) || ((context.notification || context.title) && amount > 2_147_483_647)) {
    return ignoredParseFailure("AMOUNT_OUT_OF_RANGE");
  }

  const merchant = time[5] ?? (nh ? lines[index + 2] : undefined);
  const tail = lines.slice(index + (time[5] ? 2 : 3));
  if (!merchant || INVALID_CARD_MERCHANT.test(merchant) || tail.length > 1 || tail.some(line => !CARD_SUMMARY.test(line))) {
    return undefined;
  }
  const occurred = embeddedOccurrence({ context, month: time[1], day: time[2], hour: time[3], minute: time[4] });
  if (occurred.kind === "failure") return ignoredParseFailure(occurred.code);
  const digits = token.replace(/[＊*X]/gu, "x").replace(/-/gu, "");
  if ((issuer === "롯데" || issuer === "삼성" || nh) && token && (digits.length !== 4 || !/\d/u.test(digits))) {
    return ignoredParseFailure();
  }
  const maskedCardToken = digits.slice(-4);
  return {
    kind: "Parsed",
    payment: {
      type: cancellation ? "cancellation" : "approval",
      amountInWon: amount,
      occurredLocalDate: occurred.occurredLocalDate,
      occurredLocalTime: occurred.occurredLocalTime,
      merchant,
      cardCompany: nh ? "농협" : issuer === "BC" ? "비씨" : issuer,
      ...(maskedCardToken ? { maskedCardToken } : {}),
    },
  };
}
