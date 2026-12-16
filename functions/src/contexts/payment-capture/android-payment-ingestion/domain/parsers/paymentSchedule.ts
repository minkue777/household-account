import { containsSensitiveNotificationContent } from "../policies/containsSensitiveNotificationContent";
import { amountInWon, receivedLocalTime, type ProviderParserContext } from "./providerParsingSupport";

export interface PaymentSchedule {
  readonly type: "cardBill" | "loan" | "bill" | "reminder";
  readonly dueDate: string;
  readonly amountInWon?: number;
  readonly issuer?: string;
  readonly title: string;
}

// 거래 연도 추론과 달리 생략된 월·연도는 도래할 첫 기한으로 해석한다.
function dueDate(today: string, day: number, month?: number, year?: number): string | undefined {
  const [y, m, d] = today.split("-").map(Number);
  let dueYear = year ?? y;
  let dueMonth = month ?? m;
  if (month === undefined && day < d) {
    dueMonth = m === 12 ? 1 : m + 1;
    if (m === 12) dueYear++;
  } else if (month !== undefined && year === undefined && (month < m || (month === m && day < d))) {
    dueYear++;
  }
  const date = new Date(Date.UTC(dueYear, dueMonth - 1, day));
  if (date.getUTCFullYear() !== dueYear || date.getUTCMonth() + 1 !== dueMonth || date.getUTCDate() !== day) {
    return undefined;
  }
  const iso = date.toISOString().slice(0, 10);
  return iso >= today ? iso : undefined;
}

const NOT_SCHEDULE = /광\s*고|이벤트|쿠폰|거절|거부|실패|취소|승인|후불교통|환불|선결제|(?:납부|출금|입금|결제)\s*(?:완료|했|하였|되었|됐)/u;

// 별도 행에 있는 금액이나 기한은 본문에서 한 번만 확인되어야 서로 짝지을 수 있다.
function single(body: string, pattern: RegExp) {
  const [first, second] = body.matchAll(pattern);
  return second ? undefined : first;
}

/** 청구 안내는 거래가 아니다. 본문 한 건에 명시된 기한과 납입액만 분류한다. */
export function parsePaymentSchedule(context: ProviderParserContext): PaymentSchedule | undefined {
  if (!/예정|납입|납부|출금일|카드대금|결제금액|이용료/u.test(context.body)) return undefined;
  const visible = context.body.replace(/\p{Cf}/gu, "").replace(/＊/gu, "*");
  if (NOT_SCHEDULE.test(visible) || containsSensitiveNotificationContent(visible)) return undefined;
  const today = receivedLocalTime(context)?.localDate;
  if (!today) return undefined;
  const tomorrow = new Date(Date.parse(today) + 86_400_000).toISOString().slice(0, 10);
  const lines = visible.split(/\r\n|[\n\r\u2028\u2029]/u).map(line => line.trim());
  const start = lines[0] === "[카드알림]" ? 2 : lines[0] === context.title.trim() ? 1 : 0;
  const body = lines.slice(start).filter(Boolean).join("\n").replace(/[ \t]+/gu, " ");
  const schedules: PaymentSchedule[] = [];
  function add(type: PaymentSchedule["type"], title: string, dueDate: string | undefined, amount?: string, issuer?: string) {
    const won = amount === undefined ? undefined : amountInWon(amount);
    if (!dueDate || (amount !== undefined && !won)) return;
    schedules.push({ type, title, dueDate, ...(won && { amountInWon: won }), ...(issuer && { issuer }) });
  }

  // 카드대금의 기준일과 실제 결제일은 서로 다르다.
  for (const [, issuer, month, day, amount] of body.matchAll(
    /^\[(롯데카드|현대카드|KB국민카드)\] *(?:[가-힣*]+님 )?(\d{1,2})\/(\d{1,2}) *(?:출금예정|결제금액|카드대금) *([\d,]+)원(?=\s|\(|$)/gmu,
  )) {
    add("cardBill", "카드대금 결제", dueDate(today, +day, +month), amount, issuer);
  }
  for (const [, amount, month, day] of body.matchAll(
    /^\[롯데법인\] *[가-힣*]+님 \d{1,2}\/\d{1,2}기준 ([\d,]+)원 (\d{1,2})\/(\d{1,2}) 결제예정(?=\s|\(|$)/gmu,
  )) {
    add("cardBill", "카드대금 결제", dueDate(today, +day, +month), amount, "롯데법인");
  }
  for (const [, month, day, amount] of body.matchAll(
    /^[가-힣*]+ *님 (\d{1,2})월 *(\d{1,2})일 결제예정금액은 ([\d,]+)원 *입니다\.?$/gmu,
  )) {
    add("cardBill", "카드대금 결제", dueDate(today, +day, +month), amount, "하나카드");
  }
  const cardDay = single(body, /^(\d{1,2})일은 현대카드 이용 금액 결제일입니다/gmu);
  if (cardDay && body.includes("[현대카드] 결제예정 금액")) {
    for (const [, amount] of body.matchAll(/^- 결제금액 *: *([\d,]+)원(?=\s|$)/gmu)) {
      add("cardBill", "카드대금 결제", dueDate(today, +cardDay[1]), amount, "현대카드");
    }
  }

  // 대출 실행액·만기일이 아닌 회차별 납입일과 금액을 읽는다.
  const loan = single(body, /((?:주택담보|신용)대출\(\d{4}\))의 (?:다음 )?(원리금|이자) 납입일(?:은 |입니다\.?\n- 납입일 *: *)(\d{4})\.(\d{1,2})\.(\d{1,2})(?=\s|입니다|$)/gu);
  if (loan) {
    const [, product, kind, year, month, day] = loan;
    for (const [, amount] of body.matchAll(/^(?:- )?납입예정금액 *: *([\d,]+)원(?=\s|$)/gmu)) {
      add("loan", product + " " + kind + " 납입", dueDate(today, +day, +month, +year), amount, "카카오뱅크");
    }
  }
  if (body.includes("[케이뱅크] 대출이 실행되었습니다")) {
    for (const [, day] of body.matchAll(/^- 대출납입기일 *: 매월 (\d{1,2})일$/gmu)) {
      add("loan", "대출 원리금 납입", dueDate(tomorrow, +day), undefined, "케이뱅크");
    }
  }
  for (const [, amount, month, day] of body.matchAll(
    /^대출금 *[\d,]+원\n납입액 ([\d,]+)원\n(\d{1,2})월 *(\d{1,2})일 출금예정$/gmu,
  )) {
    add("loan", "대출 원리금 납입", dueDate(today, +day, +month), amount, "케이뱅크");
  }
  const capital = single(body, /(?:^|\s)(\d{1,2})월 *(\d{1,2})일(?:\([월화수목금토일]\))? \d+회차 자동이체 출금일/gu);
  const product = single(body, /^■상품명 *: *([가-힣A-Za-z ]{1,30})$/gmu);
  if (body.includes("[롯데Cap 결제일안내]") && capital && product) {
    for (const [, amount] of body.matchAll(/^■금액 *: *([\d,]+)원$/gmu)) {
      add("loan", product[1] + " 납입", dueDate(today, +capital[2], +capital[1]), amount, "롯데캐피탈");
    }
  }

  const telecom = single(body, /(\d{4})년 (\d{1,2})월 납부하실 금액은 총 ([\d,]+)원/gu);
  if (body.includes("【SKT ") && telecom) {
    for (const [, day] of body.matchAll(/자동납부 *: *\S+ (\d{1,2})일 인출 예정/gmu)) {
      add("bill", "통신요금 자동납부", dueDate(today, +day, +telecom[2], +telecom[1]), telecom[3], "SKT");
    }
  }
  const tax = single(body, /^\[([가-힣]+[시군구])\].*?(\d{4})년 (\d{1,2})월 지방세 고지$/gmu);
  if (tax && +tax[3] >= 1 && +tax[3] <= 12) {
    for (const [, amount, month, day] of body.matchAll(/^- 납부금액 *: *([\d,]+)원\n- 납부기한 *: *(\d{1,2})\.(\d{1,2})$/gmu)) {
      const year = +tax[2] + (+month < +tax[3] ? 1 : 0);
      add("bill", "세금 납부", dueDate(today, +day, +month, year), amount, tax[1]);
    }
  }
  for (const [, service] of body.matchAll(/^내일은 ([가-힣A-Za-z0-9 +]{1,24}) 이용료 나가는 날이에요\.?$/gmu)) {
    add("reminder", service + " 이용료", tomorrow);
  }
  return schedules.length === 1 ? schedules[0] : undefined;
}
