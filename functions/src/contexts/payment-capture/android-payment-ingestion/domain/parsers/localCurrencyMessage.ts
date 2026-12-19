import type { AndroidProviderParseResult } from "../model/androidProviderParser";
import { amountInWon, bodyLines, type ProviderParserContext, type ProviderParserDefinition } from "./providerParsingSupport";
import {
  daejeonLocalCurrencyProviderParser,
  gyeonggiLocalCurrencyProviderParser,
  sejongLocalCurrencyProviderParser,
} from "./localCurrencyProviderParsers";

// 문자와 단축어에는 금융 앱 패키지가 없습니다. 발신 서비스 또는 지갑 이름을
// 확인하고 은행 거래의 상대방이나 잔액을 지역화폐로 간주하지 않습니다.
export function localCurrencyProvider(context: ProviderParserContext): ProviderParserDefinition | undefined {
  const { body, title } = context;
  if (/(?:입금|출금|이체)\s*[:：]?\s*\d|\d원\s*(?:입금|출금|이체)/u.test(body)) return undefined;
  const lines = bodyLines(body);
  const first = lines.find(line => line !== title && line !== "[Web발신]");
  const wallets = lines.filter(line => /\s총\s*보유\s*잔액\s*[\d,]+원$/u.test(line));
  let provider: ProviderParserDefinition | undefined;
  for (const line of [title, first, ...wallets]) {
    if (!line) continue;
    const header = line.replace(/^\[Web발신\]\s*/u, "").replace(/^\[([^\]]+)\]/u, "$1 ").trim();
    const [label, ...detail] = header.split(/\s+/u);
    if (detail.length && !/^(?:결제|승인|사용|충전|(?:총\s*)?(?:보유\s*)?잔액|(?:1Q\s*|농협\s*)?체크카드)/u.test(detail.join(" "))) continue;
    const service = label.split("_")[0];
    let matched: ProviderParserDefinition;
    if (service === "여민전" || service === "세종지역화폐") matched = sejongLocalCurrencyProviderParser;
    else if (["대전사랑카드", "온통대전", "대전지역화폐"].includes(service)) matched = daejeonLocalCurrencyProviderParser;
    else if (/^[가-힣]+지역화폐$/u.test(service)) matched = gyeonggiLocalCurrencyProviderParser;
    else continue;
    if (provider && provider !== matched) return undefined;
    provider = matched;
  }
  return provider;
}

const SERVICE_PREFIX = /^\[?(?:[가-힣]+지역화폐(?:_\S+?)?|대전사랑카드|온통대전|여민전)\]?(?:\s+|$)/u;
const PAYMENT_LINE = /^(?:(?:결제(?:\s*(?:완료|취소))?|승인|사용\s*완료)\s*[\d,]+원|[\d,]+원\s*(?:결제|승인))$/u;
const BALANCE_LINE = /^(?:총\s*)?(?:보유\s*)?잔액\s*[:：]?\s*[\d,]+원$/u;
const DATE_LINE = /^(?:\d{4}\/)?\d{2}\/\d{2}\s+\d{2}:\d{2}$/u;
const FESTIVAL_AMOUNT = /^코리요\s+그랜드\s+페스티벌\s+([\d,]+)원$/u;

// 패키지를 확인할 수 없는 채널에서는 대화나 발신자를 가맹점으로 채우지 않습니다.
// 금액·가맹점이 한 건의 결제 본문에 있어야 하며 지갑 안내 문구는 건너뜁니다.
export function completedLocalMessage(
  context: ProviderParserContext,
  result: AndroidProviderParseResult,
): boolean {
  const original = bodyLines(context.body);
  const lines = original.map(line => line.replace(/^\[Web발신\]\s*/u, "").replace(SERVICE_PREFIX, ""))
    .filter(Boolean);
  if (context.title && lines[0] === context.title && !PAYMENT_LINE.test(context.title)) lines.shift();
  if (result.kind !== "Parsed") {
    // 대화방에 잔액이 언급된 경우에는 금융 알림으로 분류하지 않습니다.
    return lines.some(line => BALANCE_LINE.test(line)) &&
      lines.every(line => BALANCE_LINE.test(line) || DATE_LINE.test(line) || /^충전(?:\s*완료)?\s*[\d,]+원$/u.test(line));
  }
  const { payment } = result;
  if (!payment || payment.amountInWon <= 0 || /^알\s*수\s*없음$|(?:…|\.{3})$/u.test(payment.merchant)) return false;
  // 경기지역화폐가 가맹점과 지갑 잔액 사이에 결제액을 한 번 더 표시합니다.
  if (FESTIVAL_AMOUNT.test(payment.merchant)) return false;
  const festival = FESTIVAL_AMOUNT.exec(lines[2] ?? "");
  if (festival) {
    return payment.localCurrencyType === "gyeonggi" && payment.type === "approval" &&
      lines.length === 4 && /^결제\s*완료\s*[\d,]+원$/u.test(lines[0]) && lines[1] === payment.merchant &&
      amountInWon(festival[1]) === payment.amountInWon &&
      /^[가-힣]+지역화폐(?:_\S+)?\s+총\s*보유\s*잔액\s*[\d,]+원$/u.test(original[original.length - 1]);
  }
  // 대전 체크카드는 시각·가맹점·잔액을 한 줄로 보냅니다.
  if (payment.localCurrencyType === "daejeon" && payment.maskedCardToken &&
      lines.length === 1 && /^(?:1Q\s*|농협\s*)?체크카드\(\d{4}\)\s+승인\s+.+\s+잔액\s*[\d,]+원$/u.test(lines[0])) return true;
  const receipts = lines.filter(line => !DATE_LINE.test(line) && !BALANCE_LINE.test(line));
  if (lines.filter(line => DATE_LINE.test(line)).length > 1 ||
      lines.filter(line => BALANCE_LINE.test(line)).length > 1) return false;
  return receipts.length === 2 && PAYMENT_LINE.test(receipts[0]) && receipts[1] === payment.merchant &&
    payment.type === (receipts[0].includes("취소") ? "cancellation" : "approval");
}
