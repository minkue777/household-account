import { describe, expect, it } from "vitest";
import { createProviderParserGoldenDriver } from "../../../support/provider-parser-golden-driver";
import { createShortcutCardMessageParserDriver } from "../../../support/shortcut-card-message-parser-driver";
import { resolveActivePaymentSource } from "../../../../src/contexts/payment-capture/android-payment-ingestion/domain/model/defaultPaymentSourceRegistry";

const receivedAt = "2026-10-07T10:00:00+09:00";
const sample = "하나(4*7*) 김*준님\n일시불 12,340원\n09/15 09:37\n누적 89,000원\n예시 백화점";
const cancelled = "하나(1*3*) 김*나님\n일시불취소 70,000원\n10/06 11:01\n누적 238,000원\n하나백화점";
const android = (packageName: string, text: string, title = "알림") => {
  const source = resolveActivePaymentSource(packageName);
  if (!source) throw new Error("등록되지 않은 출처");
  return createProviderParserGoldenDriver().parse({
    source, notification: { title, text, postedAt: receivedAt }, clockNow: receivedAt,
  });
};
const iphone = (message: string) => createShortcutCardMessageParserDriver().parse({
  message, receivedAt, zoneId: "Asia/Seoul",
});

describe("[PARSE-HANA-001][IOS-003][IOS-016] 하나카드 일시불", () => {
  it("누적액이 있어도 일시불취소의 원금 70,000원만 취소한다", () => {
    const fields = {
      amountInWon: 70000, merchant: "하나백화점", occurredLocalDate: "2026-10-06", occurredLocalTime: "11:01",
    };
    for (const prefix of ["", "[Web발신]\n", "[카드알림]\n하나카드\n"]) {
      expect(iphone(prefix + cancelled)).toEqual({
        kind: "Parsed", observationType: "cancellation", ...fields,
        cardEvidence: { companyLabel: "하나", maskedToken: "1x3x" },
      });
    }
    for (const app of ["com.android.mms", "com.hanaskcard.paycla", "com.kakao.talk"]) {
      expect(android(app, cancelled)).toEqual({
        kind: "Parsed", payment: { ...fields, type: "cancellation", cardCompany: "하나", maskedCardToken: "1*3*" },
      });
    }
  });

  it.each([
    ["누적 89,000원", "approval"], ["승인", "approval"],
    ["취소", "cancellation"], ["승인취소", "cancellation"],
  ])("%s 행과 무관하게 일시불 행에서만 금액을 읽는다", (status, type) => {
    const text = sample.replace("누적 89,000원", status);
    const fields = {
      amountInWon: 12340, occurredLocalDate: "2026-09-15",
      occurredLocalTime: "09:37", merchant: "예시 백화점",
    };
    for (const message of [
      "[Web발신]\r\n" + text.replace(/\n/gu, "\r\n"),
      "[Web발신]\n\u2068" + text.replace(/\*/gu, "＊") + "\u2069",
      "[카드알림]\n하나Pay\n" + text.replace(/\n/gu, "\u2028"),
      "[카드알림]\n테스트 대화방\n[발신자] [오전 9:38] [Web발신]\n" + text,
    ]) {
      expect(iphone(message)).toEqual({
        kind: "Parsed", observationType: type, ...fields,
        cardEvidence: { companyLabel: "하나", maskedToken: "4x7x" },
      });
    }
    for (const result of [
      android("com.android.mms", "[Web발신]\n" + text),
      android("com.samsung.android.messaging", "[Web발신]\n" + text, "\u2068하나카드\u2069"),
      android("com.kakao.talk", "[발신자] [오전 9:38] " + text),
      android("com.hanaskcard.paycla", text, "하나Pay"),
    ]) {
      expect(result).toEqual({
        kind: "Parsed", payment: { type, ...fields, cardCompany: "하나", maskedCardToken: "4*7*" },
      });
    }
  });

  it.each([
    cancelled.replace("일시불취소", "일시불취소 요청"), cancelled.replace("일시불취소", "일시불 부분취소"),
    cancelled.replace("누적 238,000원", "승인"), cancelled.replace("누적 238,000원", "누적 238,00원"),
    cancelled.replace("70,000원", "-70,000원"), cancelled + "\n" + sample,
    sample.replace("4*7*", "****"), sample.replace("4*7*", "12345"),
    sample.replace("김*준님", "님"), sample.replace("김*준님", "***님"),
    sample.replace("김*준님", "김님"), sample.replace("김*준님", "김*준"),
    sample.replace("일시불 12,340원\n", ""), sample.replace("12,340", "0"),
    sample.replace("12,340", "-12340"), sample.replace("12,340", "1,23"),
    sample.replace("12,340", "2147483648"), sample.replace("09/15", "02/30"),
    sample.replace("09:37", "24:00"), sample.replace("예시 백화점", ""),
    sample.replace("예시 백화점", "누적 89,000원"), sample.replace("누적 89,000원", "승인거절"),
    sample.replace("누적 89,000원", "승인 예정"), sample.replace("누적 89,000원", "부분취소"),
    sample.replace("누적 89,000원", "누적 금액"), sample.replace("예시 백화점", "인증번호 123456"),
    sample.replace("예시 백화점", "보안 코드 123456"), sample.replace("예시 백화점", "로그인 알림"),
    sample.replace("예시 백화점", "하나(4321) 김*연님"), sample.replace("예시 백화점", "[Web발신]"),
    sample.replace("예시 백화점", "신한카드(4321)"), sample.replace("예시 백화점", "12,340"),
    sample.replace("예시 백화점", "09/15"), sample.replace("예시 백화점", "..."),
    sample.replace("예시 백화점", "예시 백…"), sample.replace("예시 백화점", "알 수 없음"),
    sample.replace("예시 백화점", "이용대금명세서"), sample.replace("예시 백화점", "승인 거절"),
    "(광고)\n" + sample, sample + "\n" + sample, sample + "\n이벤트 안내",
    "누적 89,000원", "하나카드 일시불 12,340원 보내줘",
  ])("불완전하거나 결제 한 건으로 볼 수 없는 메시지는 제외한다 (%#)", (text) => {
    expect(iphone(text).kind).toBe("Rejected");
    expect(iphone("[카드알림]\n하나카드\n" + text).kind).toBe("Rejected");
    for (const source of ["com.android.mms", "com.kakao.talk", "com.hanaskcard.paycla"]) {
      expect(android(source, text).kind).not.toBe("Parsed");
    }
  });

  it("대화 제목의 카드번호를 본문과 합치지 않는다", () => {
    const [header, ...rest] = sample.split("\n");
    expect(iphone("[카드알림]\n" + sample).kind).toBe("Rejected");
    for (const source of ["com.android.mms", "com.kakao.talk", "com.hanaskcard.paycla"]) {
      expect(android(source, rest.join("\n"), header).kind).not.toBe("Parsed");
    }
  });

  it.each(["하나카드 승인취소", "하나카드 승인 거절", "(광고) 하나Pay", "본인확인 안내"])(
    "제목이 %s인 경우 승인 지출을 만들지 않는다", (title) => {
      for (const source of ["com.android.mms", "com.hanaskcard.paycla"]) {
        expect(android(source, sample, title).kind).not.toBe("Parsed");
      }
    },
  );

  it("취소 문구가 있는 제목과 본문의 취소 표시가 일치하면 취소로만 처리한다", () => {
    expect(android("com.hanaskcard.paycla", sample.replace("누적 89,000원", "취소"), "하나카드 승인취소"))
      .toMatchObject({ kind: "Parsed", payment: { type: "cancellation", amountInWon: 12340 } });
  });

  it("아이폰 앱 제목의 취소와 본문의 승인이 충돌하면 거부한다", () => {
    expect(iphone("[카드알림]\n하나카드 승인취소\n" + sample.replace("누적 89,000원", "승인")).kind)
      .toBe("Rejected");
  });

  it("아이폰 앱 본문 끝에 누적액이 한 줄 더 붙으면 거부한다", () => {
    expect(iphone("[카드알림]\n하나Pay\n" + sample + "\n누적 99,000원").kind).toBe("Rejected");
  });
});
