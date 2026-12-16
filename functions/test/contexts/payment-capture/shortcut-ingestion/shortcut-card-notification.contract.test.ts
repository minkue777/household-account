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
const samsung = "삼성1234승인 김*원\n12,340원 일시불\n08/08 13:33 예시매장\n누적55,000원";

describe("[IOS-016] 단축어의 카드사 알림", () => {
  const kbSms = "KB국민카드6341승인\n김*은님\n7,200원 일시불\n12/31 23:59\n겨울 서점\n누적98,000원";

  it("[PARSE-KB-001] 명의자가 별도 행인 연말 문자를 알림이나 문자로 받아도 같은 승인이다", () => {
    for (const prefix of ["[Web발신]\n", "[카드알림]\n국민카드\n[Web발신]\n"]) {
      expect(parse(prefix + kbSms, "2026-01-01T00:00:30+09:00")).toEqual({
        kind: "Parsed", observationType: "approval", amountInWon: 7200,
        merchant: "겨울 서점", occurredLocalDate: "2025-12-31", occurredLocalTime: "23:59",
        cardEvidence: { companyLabel: "국민", maskedToken: "6341" },
      });
    }
  });

  it.each([
    kbSms.replace("김*은님", "지출 예정"), kbSms.replace("6341", "****"),
    kbSms.replace("7,200", "7,20"), kbSms.replace("겨울 서점", "누적7,200원"),
    kbSms.replace("겨울 서점", "가맹…"), kbSms.replace("승인", "가승인"),
    kbSms + "\n다른 결제", kbSms + "\n" + kbSms,
  ])("국민카드 문자의 단일 승인 근거가 흐리면 등록하지 않는다 (%#)", (body) => {
    expect(parse("[Web발신]\n" + body).kind).toBe("Rejected");
  });

  it.each([
    ["법인", "13,100원 승인", 13100],
    ["", "KRW 16,007 해외승인", 16007],
  ] as const)("[PARSE-LOTTE-001] 롯데%s의 %s 원금과 카드 근거를 지킨다", (issuer, charge, amount) => {
    const text = "모의 서점\n" + charge + "\n김*은 롯데" + issuer + "6*4*\n일시불 08/29 09:01\n누적787,900원";
    const sms = parse("[Web발신]\n" + text);
    expect(sms).toMatchObject({
      kind: "Parsed", observationType: "approval", amountInWon: amount,
      merchant: "모의 서점", cardEvidence: { companyLabel: "롯데", maskedToken: "6x4x" },
    });
    expect(parse("[카드알림]\n롯데카드\n" + text)).toEqual(sms);
    expect(parse("[카드알림]\n대화방\n" + text + "\n" + text).kind).toBe("Rejected");
  });

  it.each([
    "kb-approval", "kb-cancellation", "kb-inline-approval-mega-mgc",
    "kb-inline-approval-coupang-eats", "nh-approval", "nh-cancellation",
    "samsung-approval", "samsung-cancellation", "samsung-carriage-return-lines",
    "samsung-negative-cancellation", "samsung-negative-approval-cancellation",
    "kakao-talk-current-text-priority", "kakao-talk-samsung-approval-cancellation",
    "kakao-talk-samsung-negative-cancellation",
    "lotte-installment-approval", "lotte-cancellation",
  ])("%s 알림 제목과 본문에서 카드사와 동일한 거래 정보를 얻는다", (caseId) => {
    const fixture = cases.find((entry) => entry.caseId === caseId);
    if (fixture?.expected.kind !== "Parsed" || !fixture.expected.payment) {
      throw new Error(caseId);
    }
    const { raw } = fixture;
    const { payment } = fixture.expected;
    const message = [
      "[카드알림]", raw.title, caseId.startsWith("kakao-talk-")
        ? raw.text : raw.textLines?.join("\n") ?? raw.bigText ?? raw.text,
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

  it.each([
    ["테스트 대화방 💛", "[Web발신]\r\n"],
    ["카카오톡", ""],
    ["삼성카드 승인안내", "[Web발신]\n"],
    ["", ""],
    ["대화방", "[발신자] [오후 1:35] [Web발신]\n"],
  ])("삼성카드 본문만으로 승인 한 건을 해석한다 (%#)", (title, prefix) => {
    expect(parse(`[카드알림]\r\n${title}\r\n${prefix}${samsung}`)).toEqual({
      kind: "Parsed",
      observationType: "approval",
      amountInWon: 12340,
      occurredLocalDate: "2026-08-08",
      occurredLocalTime: "13:33",
      merchant: "예시매장",
      cardEvidence: { companyLabel: "삼성", maskedToken: "1234" },
    });
  });

  it.each([
    "카카오톡\n12,340원 보내줘",
    samsung, // 제목에만 카드번호와 승인이 있고 본문은 금액으로 시작합니다.
    "대화방\n[Web발신]\n" + samsung.split("\n").slice(0, 2).join("\n"),
    "대화방\n" + samsung.replace("12,340원 일시불\n", ""),
    "대화방\n" + samsung.replace("승인", "승인 거절"),
    "대화방\n" + samsung.replace("승인", "부분취소"),
    "대화방\n" + samsung.replace("08/08", "[발신자] [오후 1:36] 08/08"),
    "대화방\n" + samsung + "\n" + samsung,
    "(광고)\n" + samsung,
    "대화방\n[(광고)] [오후 1:35] " + samsung,
    "대화방\n[인증번호 123456] [오후 1:35] " + samsung,
    "인증번호 123456\n" + samsung,
    "삼성9876승인\n" + samsung,
    "삼성9876\n" + samsung,
  ])("대화 제목과 다른 메시지에서 결제 근거를 가져오지 않는다 (%#)", (value) => {
    expect(parse("[카드알림]\n" + value)).toEqual({
      kind: "Rejected", code: "UNSUPPORTED_MESSAGE",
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

  it.each([
    [kb, "국민", "1234", "가맹점가", 12300, "2026-07-19", "10:15"],
    ["KB국민카드9876 승인\n8,800원 07/19\n가맹점나", "국민", "9876", "가맹점나", 8800, "2026-07-19", "00:00"],
    ["KB국민카드\n후불교통(신용)\n22건 30,550원\n10/14 결제예정", "국민", null, "후불교통(신용) 22건", 30550, "2026-08-31", "13:30"],
    ["페이북\n국민행복카드(신용)농협(4321)\n가맹점차 에서 7,900원 사용", "농협", "4321", "가맹점차", 7900, "2026-08-31", "13:30"],
  ] as const)("문자·앱·대화방에 공통 거래 규칙을 적용한다 (%#)", (body, companyLabel, maskedToken, merchant, amountInWon, occurredLocalDate, occurredLocalTime) => {
    for (const prefix of ["", "[카드알림]\n", "[카드알림]\n대화방\n", "[Web발신]\n"]) {
      expect(parse(prefix + body)).toEqual({
        kind: "Parsed", observationType: "approval", merchant, amountInWon, occurredLocalDate, occurredLocalTime,
        cardEvidence: maskedToken ? { companyLabel, maskedToken } : { companyLabel },
      });
    }
  });

  it("단축어 표지는 독립된 첫 줄에서만 제거한다", () => {
    expect(parse("[카드알림]\nKB국민카드0027승인 김*원님 2,600원 일시불 08/01 13:00 예시매장").kind).toBe("Parsed");
    expect(parse(kb)).toEqual(parse("[카드알림]\n대화방\n" + kb));
    expect(parse("[카드알림]" + kb).kind).toBe("Rejected");
    expect(parse("\n\u200b[카드알림]\r\n" + kb).kind).toBe("Parsed");
  });
});
