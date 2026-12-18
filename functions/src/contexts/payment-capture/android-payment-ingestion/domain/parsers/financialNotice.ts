import { containsSensitiveNotificationContent } from "../policies/containsSensitiveNotificationContent";
import { parseBankMovement, type BankMovement } from "./bankMovement";
import { parsePaymentSchedule, type PaymentSchedule } from "./paymentSchedule";
import { amountInWon, bodyLines, receivedLocalTime, type ProviderParserContext } from "./providerParsingSupport";

// 안내에서 읽은 금액과 잔액은 승인·취소로 사용할 수 없습니다.
export type FinancialNotice =
  | { readonly kind: "bank"; readonly movement: BankMovement }
  | { readonly kind: "schedule"; readonly schedule: PaymentSchedule }
  | { readonly kind: "wallet"; readonly amountInWon: number; readonly merchant: string;
      readonly occurredLocalDate: string; readonly occurredLocalTime: string }
  | { readonly kind: "information"; readonly reason: "bill-settled" | "reminder" | "failed" | "redacted" | "promotion" | "news" | "local-currency" };

function samsungWallet(context: ProviderParserContext): FinancialNotice | undefined {
  // 월렛은 결제에 쓴 카드사를 알려주지 않습니다. 삼성카드로 추정하지 않습니다.
  const [title, merchant, extra] = bodyLines(context.body);
  const amount = /^(?:₩([\d,]+)|([\d,]+)원) +결제 완료$/u.exec(title);
  if (!amount || title !== context.title || !merchant || extra || !/\p{L}/u.test(merchant) ||
      /승인|취소|예정|실패|거절|누적|잔액|\d원|광고|(?:\.{3}|…)$/u.test(merchant)) return;
  const won = amountInWon(amount[1] ?? amount[2]);
  const at = receivedLocalTime(context);
  if (!won || !at) return undefined;
  return { kind: "wallet", amountInWon: won, merchant, occurredLocalDate: at.localDate, occurredLocalTime: at.localTime };
}

export function classifyFinancialNotice(context: ProviderParserContext, packageName?: string): FinancialNotice | undefined {
  const body = context.body.replace(/\p{Cf}/gu, "");
  if (containsSensitiveNotificationContent(body)) return;
  if (body.includes("민감한 알림 콘텐츠 숨김")) return { kind: "information", reason: "redacted" };
  if (/\(광고\)|쿠폰\s*만료/u.test(body)) {
    // 승인·취소 본문에 광고가 섞인 요청은 기존의 혼합 메시지 거절 정책을 유지합니다.
    if (/승인|취소|일시불|결제\s*완료/u.test(body)) return undefined;
    return { kind: "information", reason: "promotion" };
  }
  if (/출금\s*실패|납부\s*실패/u.test(body)) return { kind: "information", reason: "failed" };
  if (packageName === "com.samsung.android.spay") return samsungWallet(context);
  if (/예정|납부|납입|카드대금|결제금액|결제일|나가는 날|출금일/u.test(body)) {
    const schedule = parsePaymentSchedule(context);
    if (schedule) return { kind: "schedule", schedule };
  }
  if (/출금|입금|이자|이체/u.test(body)) {
    const movement = parseBankMovement(context, packageName);
    if (movement) return { kind: "bank", movement };
  }
  if (/카드대금.*결제완료|결제대금.*출금되었|선결제 되었습니다|초과 납부한 금액을 환불|^\[(?:현대|롯데)카드\].*원(?:이 입금| 출금)되었습니다/mu.test(body)) {
    return { kind: "information", reason: "bill-settled" };
  }
  if (/오늘 납부 예정|자동이체가 있어요/u.test(body)) return { kind: "information", reason: "reminder" };
  if (packageName === "viva.republica.toss" && /토스증권 시그널/u.test(body)) return { kind: "information", reason: "news" };
  return undefined;
}
