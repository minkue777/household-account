import {
  cardNotificationLines,
  cardNotificationParsers,
  hasHanaCardHeader,
  kakaoMessageBlocks,
} from "../../../android-payment-ingestion/public";
import type {
  ParseShortcutCardMessageInput,
  ShortcutCardMessageParseResult,
} from "../model/shortcutCardMessage";
import type { ShortcutOccurrenceYearResolver } from "./parseShortcutCardMessage";

const MARKER = "[카드알림]";
const UNSUPPORTED = { kind: "Rejected", code: "UNSUPPORTED_MESSAGE" } as const;
const NON_PAYMENT =
  /인\s*증|OTP|비밀\s*번호|로그인|본인\s*확인|일회용|광\s*고|이벤트|혜택|거절|거부|실패|예정|미승인|부분취소|명세서|청구서|누적|총\s*사용|잔액/iu;
const TITLE =
  /^(?:\[Web발신\]|카드이용|(?:KB\s*Pay|KB국민카드|NH\s*Pay|NH카드|삼성카드|롯데카드|하나카드|하나Pay)(?:\s*(?:승인취소|승인|취소|결제|이용)\s*(?:안내|알림)?)?)$/iu;
const CARD =
  /(?:^|\s)(KB국민(?:카드)?(?:신용|체크)?|NH카드|삼성|롯데(?:카드)?) *(?:\([0-9*xX]{4}\)|[0-9*xX]{4}) *(승인취소|승인|취소)?(?=\s|$)/gu;
const SAMSUNG_HEADER = /^삼성[0-9*xX]{4}/u;

function visibleText(message: string): string {
  return message.replace(/[\u200B-\u200D\u2060\u2066-\u2069\uFEFF]/gu, "").trimStart();
}

export function isShortcutNotification(message: string): boolean {
  return visibleText(message).startsWith(MARKER);
}

function notificationBody(message: string): string {
  const normalized = visibleText(message)
    .replace(/＊/gu, "*")
    .replace(/승인 +취소/gu, "승인취소");
  // 단축어는 앱 ID 없이 표지·제목·본문을 보냅니다. 빈 제목도 한 줄로 보존합니다.
  const [marker, title = "", ...lines] = normalized.split(/\r\n|[\n\r\u2028\u2029]/u).map(line => line.trim());
  if (marker !== MARKER) return "";
  const detail = lines.join("\n");
  const blocks = kakaoMessageBlocks(detail);
  if (blocks.length > 1) return "";
  const body = blocks[0]?.replace(/^\[Web발신\]\s+/u, "") ?? "";
  // 하나카드의 네 번째 행은 누적액일 수 있습니다. 금액·행 수는 전용 파서에서 검증합니다.
  const hana = hasHanaCardHeader(body);
  const trailingTotal = /(?:^|\s)(?:총누적|누적|총\s*사용|잔액)(?:금액)?\s*[\d,]+원\s*$/u;
  if (NON_PAYMENT.test(hana ? normalized.replace(/누적\s*[\d,]+원/u, "") : normalized.replace(trailingTotal, ""))) return "";
  if (hana && title.includes("취소") && !body.includes("취소")) return "";
  if (hasHanaCardHeader(title)) return "";
  if (hana || SAMSUNG_HEADER.test(body)) {
    if (!TITLE.test(title) && (title.match(CARD) || /승인|취소|\d원|\d\/\d|\d:\d/u.test(title))) return "";
    return hana ? body : body.replace(trailingTotal, "").trim();
  }
  // 대화방 이름에 들어 있는 삼성카드 번호로 잘린 본문을 완성하지 않습니다.
  if (SAMSUNG_HEADER.test(title)) return "";
  const content = cardNotificationLines([title, ...lines].join("\n"));
  return (TITLE.test(content[0]) ? content.slice(1) : content).join("\n").replace(trailingTotal, "").trim();
}

function selectParser(body: string) {
  if (hasHanaCardHeader(body)) return cardNotificationParsers.hana;
  // 단축어에는 게시 시각이 없습니다. 수신 시각이나 묶음 중 첫 거래로 대체하지 않습니다.
  const amount = /(?:^|\s)(-?[\d,]+)원(?=\s|승인|취소|$)/u.exec(body);
  const occurrence = /(?:^|\s)\d{1,2}\/\d{1,2}\s+\d{2}:\d{2}(?=\s|$)/u.exec(body);
  if (
    body.match(/승인취소|승인|취소/gu)?.length !== 1 ||
    body.match(/\d원/gu)?.length !== 1 ||
    body.match(/\d\/\d/gu)?.length !== 1 ||
    body.match(/\d:\d/gu)?.length !== 1 ||
    !amount || !occurrence || amount.index >= occurrence.index
  ) return undefined;

  const cards = [...body.matchAll(CARD)];
  if (cards.length !== 1) return undefined;
  const [, issuer, action] = cards[0];
  if (amount[1].startsWith("-") && issuer !== "삼성") return undefined;
  // 롯데는 카드 헤더가 없고, 가맹점 다음 행에 금액과 동작을 함께 표시합니다.
  if (issuer.startsWith("롯데")) {
    return /^.+\n[\d,]+원 *(?:승인|취소)\n/u.test(body)
      ? cardNotificationParsers.lotte
      : undefined;
  }
  if (cards[0].index !== 0 || !action) return undefined;
  if (issuer.startsWith("KB국민")) return cardNotificationParsers.kb;
  if (issuer === "삼성") return cardNotificationParsers.samsung;
  if (issuer === "NH카드") return cardNotificationParsers.nh;
  return undefined;
}

export function parseShortcutNotification(input: {
  readonly command: ParseShortcutCardMessageInput;
  readonly resolveOccurrenceYear: ShortcutOccurrenceYearResolver;
}): ShortcutCardMessageParseResult {
  const body = notificationBody(input.command.message);
  return parseCardBody(body, input.command.receivedAt, input.resolveOccurrenceYear);
}

export function parseCardBody(
  body: string, clockNow: string, resolveOccurrenceYear: ShortcutOccurrenceYearResolver,
): ShortcutCardMessageParseResult {
  const parse = selectParser(body);
  if (parse === undefined) return UNSUPPORTED;
  const result = parse({
    title: "",
    body,
    clockNow,
    resolveOccurrenceYear,
  });
  if (result.kind !== "Parsed") {
    return result.code === "INVALID_DATE" || result.code === "INVALID_TIME"
      ? { kind: "Rejected", code: result.code }
      : UNSUPPORTED;
  }

  const payment = result.payment;
  if (
    !payment ||
    payment.timeSource !== undefined ||
    !payment.maskedCardToken ||
    !/\d/u.test(payment.maskedCardToken) ||
    payment.amountInWon <= 0 ||
    payment.merchant === "알수없음" ||
    (payment.type === "cancellation") !== body.includes("취소")
  ) return UNSUPPORTED;

  return {
    kind: "Parsed",
    observationType: payment.type,
    amountInWon: payment.amountInWon,
    occurredLocalDate: payment.occurredLocalDate,
    occurredLocalTime: payment.occurredLocalTime,
    merchant: payment.merchant,
    cardEvidence: {
      companyLabel: payment.cardCompany,
      maskedToken: payment.maskedCardToken.replace(/[X*]/gu, "x"),
    },
  };
}
