import { describe, expect, it } from "vitest";
import { readContractJson } from "../../../support/contract-json";
import type {
  AndroidProviderParseResult,
  AndroidRawNotification,
} from "../../../support/provider-parser-golden-driver";
import { createShortcutCardMessageParserDriver } from "../../../support/shortcut-card-message-parser-driver";

const { cases } = readContractJson<{
  cases: readonly {
    caseId: string;
    raw: AndroidRawNotification;
    expected: AndroidProviderParseResult;
  }[];
}>("fixtures/payment-capture/android-provider-parser-golden.v1.json");

function parse(message: string, receivedAt = "2026-08-31T13:30:00+09:00") {
  return createShortcutCardMessageParserDriver().parse({
    message,
    receivedAt,
    zoneId: "Asia/Seoul",
  });
}

const kb = "KB국민카드1234 승인\n12,300원 일시불\n07/19 10:15\n가맹점가";

describe("[IOS-016] 단축어의 카드사 알림", () => {
  it.each([
    "kb-approval", "kb-cancellation", "kb-inline-approval-mega-mgc",
    "kb-inline-approval-coupang-eats", "nh-approval", "nh-cancellation",
    "samsung-approval", "samsung-cancellation", "samsung-carriage-return-lines",
    "samsung-negative-cancellation", "samsung-negative-approval-cancellation",
    "lotte-installment-approval", "lotte-cancellation",
  ])("%s 알림 제목과 본문에서 카드사와 동일한 거래 정보를 얻는다", (caseId) => {
    const fixture = cases.find((entry) => entry.caseId === caseId);
    if (fixture?.expected.kind !== "Parsed" || !fixture.expected.payment) {
      throw new Error(caseId);
    }
    const { raw } = fixture;
    const { payment } = fixture.expected;
    const message = [
      "[카드알림]", raw.title, raw.textLines?.join("\n") ?? raw.bigText ?? raw.text,
    ].join("\n");
    expect(parse(message, raw.postedAt)).toEqual({
      kind: "Parsed",
      observationType: payment.type,
      amountInWon: payment.amountInWon,
      occurredLocalDate: payment.occurredLocalDate,
      occurredLocalTime: payment.occurredLocalTime,
      merchant: payment.merchant,
      cardEvidence: {
        companyLabel: payment.cardCompany,
        maskedToken: payment.maskedCardToken?.replace(/\*/gu, "x"),
      },
    });
  });

  it("KB Pay 제목 뒤 한 줄 승인에도 서울 수신 시각으로 연도를 추론한다", () => {
    expect(parse(
      "[카드알림]\u2028KB Pay\u2029KB국민카드0027승인 김*원님 2,600원 일시불 12/31 23:59 메가MGC커피 누적8,363,513원",
      "2026-01-01T00:00:00+09:00",
    )).toEqual({
      kind: "Parsed",
      observationType: "approval",
      amountInWon: 2600,
      occurredLocalDate: "2025-12-31",
      occurredLocalTime: "23:59",
      merchant: "메가MGC커피",
      cardEvidence: { companyLabel: "국민", maskedToken: "0027" },
    });
  });

  it.each([
    "KB Pay\n1234 승인\n12,300원 일시불\n07/19 10:15\n가맹점가",
    "KB국민카드\n1234 승인\n12,300원 일시불\n07/19 10:15\n가맹점가",
    "KB국민카드9876 승인\n8,800원 07/19\n가맹점나",
    "KB국민카드\n후불교통(신용)\n22건 30,550원\n10/14 결제예정",
    "페이북\n국민행복카드(신용)농협(4321)\n가맹점차 에서 7,900원 사용",
    kb.replace("1234", "****"),
    kb.replace("1234", "12345"),
    kb.replace("1234", ""),
    kb.replace("승인", ""),
    kb.replace("승인", "승인 거절"),
    kb.replace("12,300원", "누적12,300원"),
    kb.replace("12,300원", "누적 12,300원"),
    kb.replace("12,300원", "0원"),
    kb.replace("12,300원", "-12,300원"),
    kb.replace("12,300원", "1e3원"),
    kb.replace("가맹점가", "누적8,363,513원"),
    kb.replace("가맹점가", "삼성4321"),
    kb.replace("07/19", "07/18\n07/19"),
    "KB국민카드1234 승인\n07/19 10:15\n12,300원 일시불\n가맹점가",
    kb + "\n" + kb,
    kb + "\n삼성1234취소 김*원\n21,000원\n07/19 10:15 다른가맹점",
    kb + "\n8,000원",
    kb + "\n07/19 11:00",
    kb + "\n인증번호 954321",
    kb + "\n본인 확인 954321",
    kb + "\n로그인 코드 954321",
    kb.replace("KB국민카드", "새카드"),
    kb + "\nOTP 123456",
    "(광고)\n" + kb,
  ])("결제를 한 건으로 확정할 수 없으면 거부한다 (%#)", (body) => {
    expect(parse("[카드알림]\n" + body)).toEqual({
      kind: "Rejected", code: "UNSUPPORTED_MESSAGE",
    });
  });

  it.each([
    ["07/19 24:00", "INVALID_TIME"],
    ["02/30 10:15", "INVALID_DATE"],
  ])("발생 시각 %s의 오류를 보존한다", (at, code) => {
    expect(parse("[카드알림]\n" + kb.replace("07/19 10:15", at))).toEqual({
      kind: "Rejected", code,
    });
  });

  it("알림 표지가 독립된 첫 줄인 경우에만 앱 전용 형식을 처리한다", () => {
    expect(parse(kb).kind).toBe("Rejected");
    expect(parse("[카드알림]" + kb).kind).toBe("Rejected");
    expect(parse("\n\u200b[카드알림]\r\n" + kb).kind).toBe("Parsed");
  });
});
