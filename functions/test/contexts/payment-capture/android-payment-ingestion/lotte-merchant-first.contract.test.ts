import { describe, expect, it } from "vitest";
import { createProviderParserGoldenDriver } from "../../../support/provider-parser-golden-driver";
import { createShortcutCardMessageParserDriver } from "../../../support/shortcut-card-message-parser-driver";

const sms = { packageName: "com.samsung.android.messaging", parserId: "sms-card-message-parser" };
const app = { packageName: "com.lcacApp", parserId: "lotte-card-parser" };
const kakaotalk = { packageName: "com.kakao.talk", parserId: "kakao-talk-financial-message-parser" };
const receivedAt = "2027-01-01T00:17:20+09:00";
const dateTime = "일시불 12/31 20:42";
const token = "박*연 롯데4*2*";
const usd = "해외문구점\nUSD 17.86 해외승인\n" + token + "\n" + dateTime + "\n누적321,500원";
const corporate = "문구할인점\n13,560원 승인\n박*연 롯데법인4382\n" + dateTime + "\n누적321,500원";
const personal = corporate.replace("법인", "");
const cancellation = "쇼핑결제대행\n33,420원 취소완료\n" + token + "\n12/30";
const autopay = "가상 통신요금 자동이체\n18,600원(1건) 승인\n" + token + "\n12/31";

function android(text: string, source = sms, title = "롯데카드") {
  return createProviderParserGoldenDriver().parse({
    source, notification: { title, text, postedAt: receivedAt }, clockNow: "2027-01-02T06:00:00Z",
  });
}

function shortcut(message: string) {
  return createShortcutCardMessageParserDriver().parse({ message, receivedAt, zoneId: "Asia/Seoul" });
}

describe("[T-PARSE-001][PARSE-LOTTE-001] 롯데 가맹점 우선 통지", () => {
  const card = "남*희 롯데3*5*";
  const approval = "가상오피스\n29,800원 승인\n" + card + "\n일시불 12/31 21:15";

  it.each([
    approval.replace("29,800원 승인", "29,800원 승인\n14,300원 취소"),
    approval.replace("29,800원 승인", "14,300원 승인\n29,800원 승인"),
    approval.replace("29,800원 승인", "29,800원 승인\n14,300원"),
    approval.replace("29,800원 승인", "29,800원 승인\n취소"),
    approval.replace(card, card + "\n남*희 롯데(8451)"),
    approval.replace(card, card + " 롯데(8451)"),
    approval.replace(card, "롯데3*5*3*"),
    approval.replace("3*5*", "345678"),
    approval.replace("3*5*", "****"),
    approval.replace("3*5*", "(Xx*＊)"),
    approval.replace("3*5*", "카드(3541)0"),
    approval.replace("3*5*", "카드(3541"),
    approval.replace("3*5*", "*5*"),
    approval.replace("29,800", "0"),
    approval + "\n누적23,800원\n누적55,220원",
    "14,300원 취소\n" + approval,
    "남*희 롯데5267\n" + approval,
  ])("[T-PARSE-002] 다른 승인·취소·금액·카드가 섞이거나 번호가 부정확하면 거부한다 (%#)", text => {
    for (const source of [app, sms, kakaotalk]) expect(android(text, source).kind).toBe("Ignored");
    expect(shortcut("[Web발신]\n" + text).kind).toBe("Rejected");
    expect(shortcut("[카드알림]\n롯데카드\n" + text).kind).toBe("Rejected");
  });

  it.each(["승인취소 거절", "취소 실패", "부분 취소", "결제취소 예정", "취소 신청", "승인취소 요청",
    "인증번호 132546", "롯데카드(2147)", "12,000원 취소"])(
    "[T-PARSE-002] 앱 제목이 완료된 취소와 일치하지 않으면 거부한다 (%s)", title => {
      expect(android(approval.replace("승인", "승인취소"), app, title).kind).toBe("Ignored");
    });

  it("앱 표시용 네 자리 괄호 번호와 숫자가 한 자리만 보이는 번호도 원래대로 처리한다", () => {
    expect(android(approval.replace(card, "롯데카드(7015)"), app, "카드이용")).toMatchObject({
      kind: "Parsed", payment: { amountInWon: 29_800, maskedCardToken: "7015", merchant: "가상오피스" },
    });
    expect(android(approval.replace("3*5*", "＊X5*"))).toMatchObject({
      kind: "Parsed", payment: { amountInWon: 29_800, maskedCardToken: "*x5*", merchant: "가상오피스" },
    });
  });

  it.each(["승인취소", "승인 취소"])("개인·법인카드의 %s는 새 지출이 아니다", status => {
    for (const original of [personal, corporate]) {
      const text = original.replace("승인", status);
      for (const source of [app, sms]) {
        expect(android(text, source)).toMatchObject({ kind: "Parsed", payment: {
          type: "cancellation", amountInWon: 13_560, maskedCardToken: "4382", merchant: "문구할인점",
        } });
      }
      for (const prefix of ["[Web발신]\n", "[카드알림]\n롯데카드\n"]) {
        expect(shortcut(prefix + text)).toMatchObject({ kind: "Parsed", observationType: "cancellation",
          amountInWon: 13_560, merchant: "문구할인점" });
      }
    }
  });

  it.each(["승인예정", "승인 실패", "승인거절", "승인취소 요청", "취소 신청", "취소예정"])(
    "[T-PARSE-002] 승인이나 취소가 완료되지 않으면 무시한다 (%s)", status => {
      const text = personal.replace("승인", status);
      expect(android(text).kind).toBe("Ignored");
      expect(android(text, app).kind).toBe("Ignored");
      expect(shortcut("[Web발신]\n" + text).kind).toBe("Rejected");
    });

  it.each([
    [corporate, "문구할인점", 13_560, "4382"],
    [usd.replace("USD 17.86", "KRW 18,520"), "해외문구점", 18_520, "4*2*"],
  ] as const)("법인·해외 원화 승인의 실제 금액과 거래 시각을 읽는다 (%#)", (text, merchant, amount, card) => {
    const payment = { type: "approval", amountInWon: amount, merchant, cardCompany: "롯데",
      maskedCardToken: card, occurredLocalDate: "2026-12-31", occurredLocalTime: "20:42" };
    expect(android("[Web발신]\n" + text)).toEqual({ kind: "Parsed", payment });
    expect(android(text, app)).toEqual({ kind: "Parsed", payment });
    expect(android(text, kakaotalk, "대화방")).toEqual({ kind: "Parsed", payment });
    expect(shortcut("[Web발신]\n" + text)).toMatchObject({ kind: "Parsed", observationType: "approval",
      amountInWon: amount, merchant, cardEvidence: { companyLabel: "롯데", maskedToken: card.replace(/\*/gu, "x") } });
  });

  it.each([["17.86", 17.86], ["1,710.90", 1710.9], ["0.01", 0.01]] as const)(
    "USD %s 해외승인을 누적 원화액과 분리하고 환산 전 원금을 보존한다", (raw, amount) => {
      const text = usd.replace("17.86", raw);
      const foreignCurrencyPayment = { type: "approval", currency: "USD", amount, merchant: "해외문구점",
        cardCompany: "롯데", maskedCardToken: "4*2*", occurredLocalDate: "2026-12-31", occurredLocalTime: "20:42" };
      expect(android("[Web발신]\n" + text)).toEqual({ kind: "Parsed", foreignCurrencyPayment });
      expect(shortcut("[카드알림]\n대화방\n" + text)).toEqual({ kind: "ForeignPayment", foreignCurrencyPayment });
    });

  it.each([
    [cancellation, "cancellation", "쇼핑결제대행", 33_420, "2026-12-30"],
    [autopay, "approval", "가상 통신요금 자동이체", 18_600, "2026-12-31"],
  ] as const)("날짜만 있는 통지는 재전송해도 같은 날 12시로 해석한다 (%#)", (text, type, merchant, amount, day) => {
    expect(android("[Web발신]\n" + text)).toEqual({ kind: "Parsed", payment: {
      type, merchant, amountInWon: amount, maskedCardToken: "4*2*", cardCompany: "롯데",
      occurredLocalDate: day, occurredLocalTime: "12:00", timeSource: "dateOnly",
    } });
    const message = "[Web발신]\n" + text;
    const parsed = shortcut(message);
    expect(shortcut("[카드알림]\n롯데카드\n" + text)).toEqual(parsed);
    expect(shortcut("[카드알림]\n테스트 대화방\n" + text)).toEqual(parsed);
    expect(parsed).toMatchObject({ kind: "Parsed", observationType: type,
      merchant, amountInWon: amount, occurredLocalDate: day, occurredLocalTime: "12:00" });
    expect(createShortcutCardMessageParserDriver().parse({
      message, receivedAt: "2027-01-04T17:30:00+09:00", zoneId: "Asia/Seoul",
    })).toEqual(parsed);
    expect(createShortcutCardMessageParserDriver().parse({
      message, receivedAt: day + "T08:30:00+09:00", zoneId: "Asia/Seoul",
    })).toEqual(parsed);
  });

  it("[T-PARSE-002] 취소 제목 아래의 승인이나 제목에서 가맹점을 가져온 불완전한 거래는 거절한다", () => {
    for (const source of [app, sms]) {
      expect(android(usd, source, "롯데카드 승인취소").kind).toBe("Ignored");
      expect(android(personal, source, "롯데카드 승인취소").kind).toBe("Ignored");
      expect(android(usd, source, "롯데카드 가승인").kind).toBe("Ignored");
      expect(android(usd.slice(usd.indexOf("\n") + 1), source, "해외문구점").kind).toBe("Ignored");
    }
    expect(shortcut("[카드알림]\n롯데카드 승인취소\n" + usd).kind).toBe("Rejected");
  });

  it.each([
    ...["0", "0.00", "-5", "1,20", "5.432", "12.", "8,888,888,888.00"].map(value => usd.replace("17.86", value)),
    usd.replace("USD", "KRW"), usd.replace("USD", "EUR"), usd.replace("해외승인", "해외승인 거절"),
    usd.replace("해외문구점", "인증번호 123456"), usd.replace("해외문구점", "누적12,000원"),
    usd.replace("해외문구점", "0409528"), usd.replace("해외문구점", "980 원"),
    usd.replace("321,500", "321,50"), usd.replace("박*연", "취소"),
    usd.replace("4*2*", "****"), usd.replace("4*2*", "12345"), usd.replace("12/31", "13/32"),
    usd.replace("20:42", "27:02"), usd.replace(dateTime, "12/31"), usd.replace("누적321,500원", "신규 가입 혜택"),
    "결제 예정 안내\n" + usd, "(광고)\n" + usd, usd + "\n" + usd,
    corporate.replace("13,560", "0"), corporate.replace("승인", "승인예정"),
    corporate.replace("13,560원 승인", "누적13,560원 승인"), corporate.replace(dateTime, "12/31"),
    cancellation.replace("취소완료", "부분취소완료"), cancellation.replace("12/30", "02/31"),
    autopay.replace("1건", "2건"), autopay.replace("자동이체", "자동납부 예정"), autopay.replace(" 자동이체", ""),
    autopay + "\n" + cancellation, "롯데카드 가승인\n" + usd,
  ])("[T-PARSE-002] 미확정·혼합·민감·손상 알림은 결제가 아니다 (%#)", text => {
    expect(android(text).kind).toBe("Ignored");
    expect(android(text, app).kind).toBe("Ignored");
    expect(shortcut("[Web발신]\n" + text).kind).toBe("Rejected");
  });
});
