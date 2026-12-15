import {
  containsSensitiveNotificationContent,
  hasHanaCardHeader,
  kakaoMessageBlocks,
  parsePaymentMessage,
  type PaymentOccurrenceYearResolver,
} from "../../../android-payment-ingestion/public";
import type {
  ParseShortcutCardMessageInput,
  ShortcutCardMessageParseResult,
} from "../model/shortcutCardMessage";

const MARKER = "[카드알림]";
const UNSUPPORTED = { kind: "Rejected", code: "UNSUPPORTED_MESSAGE" } as const;
const NON_PAYMENT =
  /광\s*고|이벤트|혜택|거절|거부|실패|예정|미승인|부분\s*취소|명세서|청구서/iu;
const TITLE =
  /^(?:\[Web발신\]|카드이용|(?:KB\s*Pay|KB국민카드|NH\s*Pay|NH카드|삼성카드|롯데카드|하나카드|하나Pay)(?:\s*(?:승인취소|승인|취소|결제|이용)\s*(?:안내|알림)?)?)$/iu;
const CARD = /(?:^|\s)(KB국민(?:카드)?(?:신용|체크)?|NH(?:농협)?카드|삼성|롯데(?:카드)?|신한|국민|현대|하나|우리|BC|NH) *(?:\([0-9*xX]{4}\)|[0-9*xX]{4}) *(승인취소|승인|취소)?(?=\s|$)/gu;
const TRANSACTION_TITLE = /^(?:KB국민|NH카드|(?:결제\s*(?:완료|취소)?|사용 완료|승인)\s*[\d,]+원$|[\d,]+(?:원| JPY) 결제(?: 완료| 취소)?$|네이버페이$|결제가 완료되었어요$|결제되었어요$|(?:[가-힣]+지역화폐(?:_\S+)?|여민전|온통대전|대전사랑카드)$)/u;

export function isShortcutNotification(message: string): boolean {
  return message.replace(/\p{Cf}/gu, "").trimStart().startsWith(MARKER);
}

// 단축어에는 앱 식별자가 없습니다. 대화방 이름에서 빠진 카드번호나 가맹점을 채우지 않습니다.
function notificationBody(lines: string[]): string {
  const [marker, title = "", ...detail] = lines;
  if (marker !== MARKER || /^\d[\d,]*\s*걸음$/u.test(title)) return "";
  const blocks = kakaoMessageBlocks(detail.join("\n"));
  if (blocks.length > 1) return "";
  const body = blocks[0]?.replace(/^\[Web발신\]\s+/u, "") ?? "";
  if (TITLE.test(title) || !title) return title.includes("취소") && !body.includes("취소") ? "" : body;
  if (hasHanaCardHeader(title) || /^삼성[0-9*xX]{4}/u.test(title)) return "";
  if (!body && /^(?:온통대전|대전사랑카드|대전지역화폐)\s+/u.test(title)) return title;
  if (TRANSACTION_TITLE.test(title)) return [title, body].join("\n").trim();
  if (title.match(CARD) || /승인|취소|\d원|\d\/\d|\d:\d/u.test(title) || /^KB국민/u.test(body)) return "";
  return body;
}

function hasSingleCardPayment(body: string): boolean {
  if (hasHanaCardHeader(body)) return true;
  const receipt = body.replace(/(?:^|\s)(?:총누적|누적|총\s*사용|잔액)(?:금액)?\s*[\d,]+원\s*$/u, "");
  if (/누적|총\s*사용|잔액/u.test(receipt)) return false;
  const amount = /(?:^|\s)(-?[\d,]+)원(?=\s|승인|취소|$)/u.exec(receipt);
  const occurrence = /(?:^|\s)\d{1,2}\/\d{1,2}\s+\d{1,2}:\d{2}(?=\s|$)/u.exec(receipt);
  const cards = [...receipt.matchAll(CARD)];
  if (!amount || !occurrence || amount.index >= occurrence.index || cards.length !== 1 ||
      receipt.match(/승인취소|승인|취소/gu)?.length !== 1 || receipt.match(/\d원/gu)?.length !== 1 ||
      receipt.match(/\d\/\d/gu)?.length !== 1 || receipt.match(/\d:\d/gu)?.length !== 1) return false;
  const [, issuer, action] = cards[0];
  if (amount[1].startsWith("-") && issuer !== "삼성") return false;
  return cards[0].index === 0 && !!action ||
    (issuer.startsWith("롯데") && /^.+\n[\d,]+원 *(?:승인|취소)\n/u.test(receipt));
}

function rejected(code: string, body: string, notification: boolean): ShortcutCardMessageParseResult {
  if (code === "INVALID_DATE" || code === "INVALID_TIME") return { kind: "Rejected", code };
  if (!notification) {
    if (code === "AMOUNT_NOT_POSITIVE" || code === "AMOUNT_NOT_FINITE" || code === "AMOUNT_OUT_OF_RANGE") {
      return { kind: "Rejected", code };
    }
    const issuer = /^([^\s\d*xX-]*?)[\d*xX-]+승인/u.exec(body)?.[1];
    if (issuer === "") return { kind: "Rejected", code: "CARD_COMPANY_REQUIRED" };
    if (issuer && !/^(?:삼성|신한|국민|현대|롯데|하나|우리|BC|NH(?:농협)?(?:카드)?)$/u.test(issuer)) {
      return { kind: "Rejected", code: "UNSUPPORTED_CARD_COMPANY" };
    }
  }
  return UNSUPPORTED;
}

export function parseShortcutCardMessage(input: {
  readonly command: ParseShortcutCardMessageInput;
  readonly resolveOccurrenceYear: PaymentOccurrenceYearResolver;
}): ShortcutCardMessageParseResult {
  const message = input.command.message.replace(/\p{Cf}/gu, "").replace(/＊/gu, "*")
    .replace(/승인 +취소/gu, "승인취소").trim();
  if (NON_PAYMENT.test(message) || containsSensitiveNotificationContent(message)) return UNSUPPORTED;
  const lines = message.split(/\r\n|[\n\r\u2028\u2029]/u).map(line => line.trim());
  const notification = isShortcutNotification(message);
  const body = notification ? notificationBody(lines) : lines.join("\n").replace(/^\[Web발신\]\s+/u, "");
  if (!body || (!notification && /^KB국민(?:카드)?\d/u.test(body))) return UNSUPPORTED;
  const result = parsePaymentMessage({
    title: "", body, clockNow: input.command.receivedAt, resolveOccurrenceYear: input.resolveOccurrenceYear,
  });
  if (result.kind !== "Parsed") return rejected(result.code, body, notification);
  if (result.foreignCurrencyPayment) return { kind: "ForeignPayment", foreignCurrencyPayment: result.foreignCurrencyPayment };
  const { payment, balance } = result;
  if (!payment) return balance ? { kind: "BalanceOnly", balance } : UNSUPPORTED;
  if (payment.amountInWon <= 0 || (notification && payment.amountInWon > 2_147_483_647) || /^알\s*수\s*없음$/u.test(payment.merchant) ||
      (payment.type === "cancellation") !== body.includes("취소")) return UNSUPPORTED;

  // 카드사 앱은 게시 시각으로 보완할 수 없으므로 본문에서 한 건의 거래를 확정해야 합니다.
  if (notification && !payment.localCurrencyType && !/^(?:토스|네이버페이|카카오페이|온누리상품권)$/u.test(payment.cardCompany)
      && !/^\[NH농협카드\]/u.test(body) &&
      (payment.timeSource || !payment.maskedCardToken || !/\d/u.test(payment.maskedCardToken) || !hasSingleCardPayment(body))) {
    return UNSUPPORTED;
  }
  return {
    kind: "Parsed",
    observationType: payment.type,
    amountInWon: payment.amountInWon,
    ...(payment.approvalAmountInWon === undefined ? {} : { approvalAmountInWon: payment.approvalAmountInWon }),
    ...(payment.localCurrencyType ? { localCurrencyType: payment.localCurrencyType } : {}),
    ...(balance ? { balance } : {}),
    occurredLocalDate: payment.occurredLocalDate,
    occurredLocalTime: payment.occurredLocalTime,
    merchant: payment.merchant,
    cardEvidence: {
      companyLabel: payment.cardCompany,
      ...(payment.maskedCardToken ? { maskedToken: payment.maskedCardToken.replace(/[X*]/gu, "x") } : {}),
    },
  };
}
