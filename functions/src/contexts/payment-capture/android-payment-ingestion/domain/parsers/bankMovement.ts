import { containsSensitiveNotificationContent } from "../policies/containsSensitiveNotificationContent";
import { amountInWon, bodyLines, embeddedOccurrence, receivedLocalTime, type ProviderParserContext } from "./providerParsingSupport";

export interface BankMovement {
  readonly type: "income" | "expense" | "transfer";
  readonly direction: "in" | "out";
  readonly amountInWon: number;
  readonly merchant: string;
  readonly bank: string;
  readonly occurredLocalDate: string;
  readonly occurredLocalTime: string;
  readonly balanceInWon?: number;
  readonly accountLabel?: string;
  readonly category?: string;
}

const SMS = new Set(["com.samsung.android.messaging", "com.google.android.apps.messaging", "com.android.mms"]);
const APP = new Map([
  ["com.kakaobank.channel", "카카오뱅크"], ["com.kbankwith.smartbank", "케이뱅크"],
  ["com.shinhan.sbanking", "신한은행"], ["viva.republica.toss", "토스뱅크"],
]);
const LABEL = new Map([
  ["카카오뱅크", "카카오뱅크"], ["케이뱅크", "케이뱅크"], ["토스", "토스뱅크"], ["토스뱅크", "토스뱅크"],
  ["신한은행", "신한은행"], ["신한 SOL", "신한은행"], ["신한 SOL뱅크", "신한은행"],
]);
const NOT_MOVEMENT = /광고|승인|취소|실패|예정|거절|거부|미처리|보류|요청|잔액부족|지역화폐|상품권충전|회원번호|고객번호|계좌번호|https?:\/\//iu;
const PHONE = /^01[016789][ -]?\d{3,4}[ -]?\d{4}/u;
const LONG_NUMBER = /(?:\d[ .-]*){5}/u;
const ACCOUNT = /^[가-힣a-zA-Z0-9 ]{1,25}\(\d{4}\)$/u;
const AMOUNT_FIRST = /^(?:요금납부 )?([\d,]+)원 (입금|출금|자동이체)$/u;
const DIRECTION_FIRST = /^(입금|출금) ([\d,]+)원$/u;

interface MovementFields {
  bank: string;
  amount: string;
  action: string;
  merchant: string;
  account?: string;
  time?: readonly string[];
}

function smsFields(lines: readonly string[]): MovementFields | undefined {
  // 계좌는 형식 확인에만 쓰고 조회 가능한 번호를 결과로 넘기지 않습니다.
  const text = lines.join("\n");
  const header = /^\[(KB|KB국민은행|국민은행|신한은행|하나은행|우리은행|NH농협은행|농협은행|IBK기업은행|기업은행|카카오뱅크|케이뱅크|토스뱅크)\](\d{2})\/(\d{2})[ \n](\d{2}):(\d{2})(?::[0-5]\d)?\n/u.exec(text);
  if (!header) return undefined;
  const [, bank, ...time] = header;
  const fields = text.slice(header[0].length).split("\n");
  if (fields.length !== 4 || !/\d/u.test(fields[0])) return undefined;
  if (bank === "KB" || bank.endsWith("국민은행")) {
    const [account, merchant, action, amount] = fields;
    if (!/^[\d*-]{7,22}$/u.test(account) || !/^(입금|출금)$/u.test(action)) return undefined;
    return { bank: "KB국민은행", merchant, action, amount: amount.replace(/원$/u, ""), time };
  }
  const [account, action, amount, merchant] = fields;
  if (!/^\[[\d*-]{7,22}\]$/u.test(account) || !/^(입금|출금)$/u.test(action) || !amount.endsWith("원")) return undefined;
  return { bank, action, amount: amount.slice(0, -1), merchant: merchant.replace(/^\(([^()]+)\)$/u, "$1"), time };
}

function appFields(bank: string, lines: readonly string[]): MovementFields | undefined {
  const [title, body, at] = lines;
  if (bank === "신한은행") {
    const match = /^([\d,]+)원 (.+?) ([^\s()]+\(\d{4}\))$/u.exec(body);
    const time = /^(\d{2})\.(\d{2}) (\d{2}):(\d{2})$/u.exec(at);
    if (lines.length !== 3 || !match || !time || !/^(입금|출금)$/u.test(title)) return undefined;
    return { bank, action: title, amount: match[1], merchant: match[2], account: match[3], time: time.slice(1) };
  }
  if (lines.length !== 2) return undefined;
  if (bank === "카카오뱅크" && title === "오늘은 정기이자 받는 날!") {
    const interest = /^(.+통장\(\d{4}\))에 ([\d,]+)원이 입금되었어요\.$/u.exec(body);
    if (interest) return { bank, account: interest[1], action: "입금", merchant: "정기이자", amount: interest[2] };
  }
  if (bank === "토스뱅크") {
    if (title === "이자납부완료") {
      const paid = /^([가-힣 ]{1,20}대출)의 이자 ([\d,]+)원을 냈어요\.$/u.exec(body);
      if (paid) return { bank, action: "출금", merchant: paid[1] + " 이자", account: paid[1], amount: paid[2] };
    }
    if (title === "요금납부 출금") {
      const paid = /^(내 토스뱅크 통장)에서 ([\d,]+)원이 출금됐어요\. (.+)$/u.exec(body);
      if (paid) return { bank, action: "출금", account: paid[1], merchant: paid[3].replace(PHONE, ""), amount: paid[2] };
    }
    const event = AMOUNT_FIRST.exec(title);
    if (!event) return undefined;
    return arrowFields(bank, event[2], event[1], body);
  }
  const event = DIRECTION_FIRST.exec(title);
  if (!event) return undefined;
  if (bank === "카카오뱅크") return arrowFields(bank, event[1], event[2], body);
  if (bank !== "케이뱅크") return undefined;
  const parts = body.split(/\s*\|\s*/u);
  if (parts.length !== 2 || !ACCOUNT.test(parts[1])) return undefined;
  return { bank, action: event[1], amount: event[2], merchant: parts[0], account: parts[1] };
}

function arrowFields(bank: string, action: string, amount: string, body: string): MovementFields | undefined {
  const parts = body.split(/\s*→\s*/u);
  if (parts.length !== 2) return undefined;
  const [account, merchant] = action === "입금" ? [parts[1], parts[0]] : parts;
  if (bank === "토스뱅크" ? !/^(?:내 )?토스뱅크 통장(?:\(\d{4}\))?$/u.test(account) : !ACCOUNT.test(account)) return undefined;
  return { bank, action, amount, merchant, account };
}

function classify(merchant: string, direction: BankMovement["direction"], ownerName?: string): Pick<BankMovement, "type" | "category"> {
  const key = merchant.replace(/\s/gu, "");
  if (/카드(?:대금|자동이체|자동납부|결제대금|대금납부|\(주\))?$/u.test(key)) return { type: "transfer", category: "카드대금" };
  if (/대출실행|대출금입금/u.test(key)) return { type: "transfer", category: "대출" };
  const name = key.replace(/\(.+\)$/u, "");
  const own = ownerName?.split(",").some(part => {
    const owner = part.replace(/\s/gu, "");
    return owner.length === name.length && [...owner].every((letter, i) => name[i] === "*" || letter === name[i]);
  });
  if (own) return { type: "transfer", category: "이체" };
  if (direction === "out") {
    if (/대출이자/u.test(key)) return { type: "expense", category: "이자" };
    if (/대출상환/u.test(key)) return { type: "expense", category: "대출상환" };
    if (/^(?:SKT|SK텔레콤|KT|LGU\+|LG유플러스)$/iu.test(key)) return { type: "expense", category: "통신" };
  }
  // 개인 간 송금은 수입·지출로 단정하지 않습니다.
  if (/^[가-힣*]{2,4}$/u.test(name) && !/(?:이자|급여|월급|정산|마트|식당|약국|병원|상점|문구|편의점|카페|가스|전기)$/u.test(name)) {
    return { type: "transfer", category: "이체" };
  }
  return direction === "in" ? { type: "income", category: "수입" } : { type: "expense" };
}

/** 입출금 해석만 담당합니다. 카드 승인과 지역화폐 잔액은 별도 경로에서 처리합니다. */
export function parseBankMovement(context: ProviderParserContext, packageName?: string, ownerName?: string): BankMovement | undefined {
  const source = packageName && APP.get(packageName);
  if (packageName && !source && !SMS.has(packageName)) return undefined;
  const title = context.title.replace(/\p{Cf}/gu, "").trim();
  const body = context.body.replace(/\p{Cf}/gu, "").replace(/＊/gu, "*");
  const text = title + "\n" + body;
  if (containsSensitiveNotificationContent(text) || NOT_MOVEMENT.test(text.replace(/\s/gu, ""))) return undefined;
  const lines = [...bodyLines(body)];
  if (lines[0] === "[카드알림]") lines.shift();
  const sender = LABEL.get(title);
  if (source && (sender && sender !== source || lines.includes("[Web발신]"))) return undefined;
  if (title && title !== lines[0] && (AMOUNT_FIRST.test(title) || DIRECTION_FIRST.test(title) ||
      /^(?:입금|출금|이자납부완료|요금납부 출금|오늘은 정기이자 받는 날!)$/u.test(title))) lines.unshift(title);
  if (lines[0] === title && (lines[1] === "[Web발신]" || (packageName && SMS.has(packageName)))) lines.shift();
  if (lines[0] === "[Web발신]") lines.shift();
  const tail = /^잔액\s*([\d,]+)원?$/u.exec(lines.at(-1) ?? "");
  const balanceInWon = tail && amountInWon(tail[1]);
  if (tail && balanceInWon === undefined) return undefined;
  if (tail) lines.pop();
  let fields = source ? undefined : smsFields(lines);
  if (!fields) {
    if (packageName && SMS.has(packageName)) return undefined;
    const label = LABEL.get(lines[0]);
    if (label) lines.shift();
    const bank = source || sender || label || (body.includes("내 토스뱅크 통장") ? "토스뱅크" : undefined);
    if (!bank || (label && bank !== label)) return undefined;
    fields = appFields(bank, lines);
  }
  if (!fields) return undefined;
  const { bank, account, time } = fields;
  const amount = amountInWon(fields.amount);
  const merchant = fields.merchant.trim().replace(/\s*\([^()]*통장\d{4}\)$/u, "").replace(/대출실행\s*\(\s*원금\s*\)/u, "대출실행(원금)");
  if (!amount || !merchant || merchant.length > 60 || !/[가-힣a-z]/iu.test(merchant) ||
      /\d\s*원|잔액|[→|]/u.test(merchant) || LONG_NUMBER.test(merchant) || (account && LONG_NUMBER.test(account))) return undefined;
  const received = receivedLocalTime(context);
  if (!received) return undefined;
  const occurred = time && embeddedOccurrence({ context, month: time[0], day: time[1], hour: time[2], minute: time[3] });
  if (occurred?.kind === "failure") return undefined;
  const direction = fields.action === "입금" ? "in" : "out";
  return {
    ...classify(merchant, direction, ownerName), direction, bank, merchant, amountInWon: amount,
    occurredLocalDate: occurred?.occurredLocalDate ?? received.localDate,
    occurredLocalTime: occurred?.occurredLocalTime ?? received.localTime,
    ...(account && { accountLabel: bank + " " + account }),
    ...(balanceInWon != null && { balanceInWon }),
  };
}
