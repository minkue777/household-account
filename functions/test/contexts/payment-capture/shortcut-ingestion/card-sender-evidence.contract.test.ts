import { describe, expect, it } from "vitest";
import { createProviderParserGoldenDriver } from "../../../support/provider-parser-golden-driver";
import { createShortcutCardMessageParserDriver } from "../../../support/shortcut-card-message-parser-driver";

const receivedAt = "2026-12-03T14:15:00+09:00";
function android(text: string, title: string, sms = false) {
  return createProviderParserGoldenDriver().parse({
    source: sms ? { packageName: "com.samsung.android.messaging", parserId: "sms-card-message-parser" }
      : { packageName: "com.kakao.talk", parserId: "kakao-talk-financial-message-parser" },
    notification: { title, text, postedAt: receivedAt }, clockNow: receivedAt,
  });
}
function iphone(message: string) {
  return createShortcutCardMessageParserDriver().parse({ message, receivedAt, zoneId: "Asia/Seoul" });
}

describe("[PARSE-COMMON-001][IOS-016] 카드 알림 본문 검증", () => {
  const body = "신한카드(4021)승인 김*예 5,600원(일시불)12/03 14:10 작은 서점 누적97,600원";
  const approval = { amountInWon: 5600, occurredLocalDate: "2026-12-03", occurredLocalTime: "14:10", merchant: "작은 서점" };
  it("신한카드 알림톡 제목에 의존하지 않고 승인액과 카드번호를 읽는다", () => {
    expect(android(body, "알림톡")).toEqual({ kind: "Parsed", payment: {
      ...approval, type: "approval", cardCompany: "신한", maskedCardToken: "4021",
    } });
    for (const header of ["[카드알림]\n신한카드\n", "[Web발신]\n"]) {
      expect(iphone(header + body)).toEqual({
        ...approval, kind: "Parsed", observationType: "approval", cardEvidence: { companyLabel: "신한", maskedToken: "4021" },
      });
    }
  });

  it.each([
    body.replace("4021", "****"), body.replace("승인", "승인취소"), body.replace("승인", "승인 예정"),
    body.replace("5,600", "0"), body.replace("5,600", "56,0"), body.replace("12/03", "02/30"),
    body.replace("작은 서점", "누적4,300원"), body.replace("작은 서점", "작은 서…"), body.replace("작은 서점", "알 수 없음"),
    body + "\n" + body, "인증번호 951753\n" + body, "광고\n" + body, "확인해 주세요\n" + body,
  ])("한 건의 승인으로 볼 수 없으면 거부한다 (%#)", text => {
    expect(android(text, "신한카드").kind).not.toBe("Parsed");
    expect(iphone("[카드알림]\n신한카드\n" + text).kind).toBe("Rejected");
  });

  it.each(["1588-0000", "010-0000-0000", "\u2068+82 10 0000 0000\u2069", "대화방", ""])(
    "발신번호·웹 발신 표시와 무관하게 같은 카드 본문은 같은 금액과 가맹점으로 읽는다 (%#)", title => {
    const sms = "KB국민카드1964승인\n정*우님\n7,700원 일시불\n12/03 13:25\n식료품점\n누적99,000원";
    const charge = { amountInWon: 7700, merchant: "식료품점", occurredLocalDate: "2026-12-03", occurredLocalTime: "13:25" };
    for (const message of [sms, "[Web발신]\n" + sms]) {
      expect(android(message, title, true)).toEqual({
        kind: "Parsed", payment: { ...charge, type: "approval", cardCompany: "국민", maskedCardToken: "1964" },
      });
      for (const prefix of ["", "[카드알림]\n" + title + "\n"]) {
        expect(iphone(prefix + message)).toEqual({
          ...charge, kind: "Parsed", observationType: "approval", cardEvidence: { companyLabel: "국민", maskedToken: "1964" },
        });
      }
    }
    expect(android("물품 취소 1400원 맞으세요?", title, true).kind).toBe("Ignored");
    expect(iphone("물품 취소 1400원 맞으세요?").kind).toBe("Rejected");
  });

  it.each(["****", "12345", "123456"])("롯데 승인 문자에서 잘못된 번호 %s의 뒤 네 자리로 추정하지 않는다", token => {
    const message = "롯데" + token + "승인 김*예\n5,600원 일시불\n12/03 14:10 작은 서점";
    expect(android(message, "롯데카드", true).kind).toBe("Ignored");
    expect(iphone(message).kind).toBe("Rejected");
  });
});
