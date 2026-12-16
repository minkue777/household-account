import { describe, expect, it, vi } from "vitest";
import { readForeignPayment } from "../../../../src/contexts/household-finance/ledger/public";
import { matchesCapturedApprovalCancellation } from "../../../../src/contexts/payment-capture/android-payment-ingestion/domain/policies/capturedApprovalCancellation";
import { convertForeignPayment } from "../../../../src/contexts/payment-capture/android-payment-ingestion/public";
import { createProviderParserGoldenDriver } from "../../../support/provider-parser-golden-driver";
import { createShortcutCardMessageParserDriver } from "../../../support/shortcut-card-message-parser-driver";

const date = "2026-12-13";
const rate = { rateDate: "2026-12-11", rateInWon: 1340.88, provider: "frankfurter-ecb" } as const;

describe("[PARSE-LOTTE-001][PARSE-TOSS-001] 외화 결제 원금과 원화 환산", () => {
  it.each([
    [32.63, 1340.88, 43_753],
    [0.01, 1340.88, 13],
    [0.29, 1450, 421],
    [68.75, 1200.08, 82_506],
  ])("USD %s에 고시 환율 %s를 적용해 원 단위로 반올림하고 원금을 보존한다", async (amount, rateInWon, expected) => {
    const getRateInWon = vi.fn(async () => ({ ...rate, rateInWon }));
    const converted = await convertForeignPayment({ currency: "USD", amount, occurredLocalDate: date }, { getRateInWon });
    expect(getRateInWon).toHaveBeenCalledWith("USD", date);
    const stored = { ...rate, rateInWon, currency: "USD", amount };
    expect(converted).toEqual({ amountInWon: expected, foreignPayment: stored });
    expect(readForeignPayment(stored)).toEqual(stored);
  });

  it.each([
    ["USD", 0.011], ["USD", Infinity], ["USD", 0], ["USD", -2], ["USD", "1.25"], ["USD", Number.MAX_SAFE_INTEGER],
    ["JPY", 0.29], ["EUR", 12],
  ])("%s %s는 유효한 결제 원금으로 읽지 않는다", (currency, amount) => {
    expect(readForeignPayment({ currency, amount, ...rate })).toBeUndefined();
  });

  it("센트 미만 금액, 범위 밖 원화 환산액 및 미래 환율을 거절한다", async () => {
    const foreign = { currency: "USD", amount: 1, occurredLocalDate: date } as const;
    const reader = { getRateInWon: async () => rate };
    expect(await convertForeignPayment({ ...foreign, amount: 1.005 }, reader)).toBeUndefined();
    expect(await convertForeignPayment({ ...foreign, amount: 2_000_000 }, reader)).toBeUndefined();
    expect(await convertForeignPayment(foreign, { getRateInWon: async () => ({ ...rate, rateDate: "2026-12-14" }) })).toBeUndefined();
  });

  it("[CAN-003] 같은 카드와 가맹점에서 원금 숫자가 같아도 통화가 다르면 취소하지 않는다", () => {
    const card = { merchant: "가상상점", canonicalCardId: "card" };
    const approval = {
      ...card, companyLabel: "롯데", lastFour: "1234", approvalDate: date, approvalAmountInWon: 13_409,
      foreignPayment: { currency: "USD", amount: 10 },
    };
    const cancellation = { ...card, cancellationDate: "2026-12-14", amountInWon: 13_480 };
    expect(matchesCapturedApprovalCancellation({ ...cancellation, foreignPayment: { currency: "USD", amount: 10 } }, approval)).toBe(true);
    expect(matchesCapturedApprovalCancellation({ ...cancellation, foreignPayment: { currency: "JPY", amount: 10 } }, approval)).toBe(false);
    expect(matchesCapturedApprovalCancellation({ ...cancellation, foreignPayment: { currency: "USD", amount: 10.01 } }, approval)).toBe(false);
    expect(matchesCapturedApprovalCancellation({ ...cancellation, amountInWon: 13_409 }, approval)).toBe(false);
  });
});

describe("[PARSE-TOSS-001][IOS-016] 토스 엔화 단일 결제", () => {
  const postedAt = "2026-12-13T10:28:40+09:00";
  const merchant = "토스뱅크 체크카드 | 문구점";
  const charge = "1,280 JPY 결제";
  const cancel = charge + " 취소";
  const payment = [charge, merchant, "잔액 90,130 JPY"].join("\n");
  const app = { packageName: "viva.republica.toss", parserId: "toss-bank-parser" };
  const sms = { packageName: "com.samsung.android.messaging", parserId: "sms-card-message-parser" };
  const android = (text: string, source = app) => createProviderParserGoldenDriver().parse({
    source, notification: { title: "토스뱅크", text, postedAt }, clockNow: postedAt,
  });
  const shortcut = (body: string) => createShortcutCardMessageParserDriver().parse({
    message: "[카드알림]\n토스뱅크\n" + body, receivedAt: postedAt, zoneId: "Asia/Seoul",
  });

  it.each([[payment, "approval"], [merchant + "\n" + cancel, "cancellation"]])(
    "금액과 가맹점 순서가 달라도 단일 거래만 반영한다 (%#)", (text, type) => {
      const foreignCurrencyPayment = { amount: 1280, currency: "JPY", merchant: "문구점", type };
      expect(android(text)).toMatchObject({ kind: "Parsed", foreignCurrencyPayment });
      expect(shortcut(text)).toMatchObject({ kind: "ForeignPayment", foreignCurrencyPayment });
    },
  );

  it.each([
    payment + "\n" + cancel, cancel + "\n" + payment, charge + "\n" + payment,
    "890원 결제\n" + payment, payment + "\n취소", "취소\n" + payment,
    payment + "\n결제 취소 예정", payment + "\n출금 실패", payment + "\n" + merchant,
    payment + "\nOTP 123456", payment + "\n(광고)",
  ])("[T-PARSE-002] 다중 거래·취소가 섞인 본문에서 일부를 골라 등록하지 않는다 (%#)", body => {
    expect(android(body).kind).toBe("Ignored");
    expect(android(body, sms).kind).toBe("Ignored");
    expect(shortcut(body).kind).not.toBe("ForeignPayment");
    expect(shortcut(body).kind).not.toBe("Parsed");
  });
});
