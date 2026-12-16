import { describe, expect, it } from "vitest";
import { createAndroidProviderParser } from "../../../../src/contexts/payment-capture/android-payment-ingestion/public";
import { resolveActivePaymentSource } from "../../../../src/contexts/payment-capture/android-payment-ingestion/domain/model/defaultPaymentSourceRegistry";
import { createShortcutCardMessageParser } from "../../../../src/contexts/payment-capture/shortcut-ingestion/public";

const postedAt = "2026-11-23T18:30:00+09:00";
const approval = "(결제) 6,300원";
const approved = "예시 문구 / 신용(일시불,3*2*) / 11.09 15:16 / 누적이용금액 258,170원";
const cancellation = "(결제취소) -113,000원";
const cancelled = "할인취소 -9,320원 / 신용(일시불,3*2*) / 11.20 13:38 / 가상주유소(주)직영점";
const hanaPay = "com.hanaskcard.paycla";
const shortcut = (message: string) => createShortcutCardMessageParser().parse({
  message, receivedAt: postedAt, zoneId: "Asia/Seoul",
});
const android = (title: string, text: string, packageName = hanaPay) => {
  const source = resolveActivePaymentSource(packageName);
  if (!source) throw new Error("등록되지 않은 출처");
  return createAndroidProviderParser().parse({
    source, notification: { title, text, postedAt }, clockNow: postedAt,
  });
};

describe("[PARSE-HANA-001][T-PARSE-001][T-PARSE-002] 하나Pay 신용 일시불 앱 알림", () => {
  it.each([
    [approval, approved, 6300, "예시 문구"],
    ["(결제) 28,400원", approved.replace("예시 문구", "편의점24가상점").replace(/\*/gu, "＊"), 28400, "편의점24가상점"],
  ] as const)("승인 %s은 제목의 거래액과 본문의 일시·가맹점을 보존한다", (title, text, amountInWon, merchant) => {
    expect(android(title, text)).toEqual({
      kind: "Parsed",
      payment: {
        type: "approval", amountInWon, merchant, cardCompany: "하나", maskedCardToken: "3*2*",
        occurredLocalDate: "2026-11-09", occurredLocalTime: "15:16",
      },
    });
  });

  it("할인취소액은 결제나 환불로 추가하지 않고 제목의 원 승인액 한 건만 취소한다", () => {
    expect(android(cancellation, cancelled)).toEqual({
      kind: "Parsed",
      payment: {
        type: "cancellation", amountInWon: 113000, merchant: "가상주유소(주)직영점", cardCompany: "하나",
        maskedCardToken: "3*2*", occurredLocalDate: "2026-11-20", occurredLocalTime: "13:38",
      },
    });
  });

  it("펼친 본문으로 잘림을 보완하되 두 거래가 묶인 알림에서 한 건만 꺼내지 않는다", () => {
    const source = { packageName: hanaPay, parserId: "hana-card-parser" };
    const notification = { title: approval, postedAt, text: "예시 문구 / 신용…", bigText: approved };
    const parser = createAndroidProviderParser();
    expect(parser.parse({ source, notification, clockNow: postedAt })).toEqual(android(approval, approved));
    expect(parser.parse({
      source, notification: { ...notification, textLines: [approved, cancelled] }, clockNow: postedAt,
    }).kind).not.toBe("Parsed");
  });

  it.each([
    [approval, approved, "approval", 6300, "예시 문구", "2026-11-09", "15:16"],
    [cancellation, cancelled, "cancellation", 113000, "가상주유소(주)직영점", "2026-11-20", "13:38"],
  ] as const)("패키지 정보 없이도 거래 헤더와 본문 전체를 확인한다 (%s)",
    (title, text, type, amountInWon, merchant, occurredLocalDate, occurredLocalTime) => {
      const message = title + "\n" + text;
      const fields = { amountInWon, merchant, occurredLocalDate, occurredLocalTime };
      for (const app of [hanaPay, "com.android.mms", "com.kakao.talk"]) {
        expect(android("알림", message, app)).toEqual({
          kind: "Parsed", payment: { type, ...fields, cardCompany: "하나", maskedCardToken: "3*2*" },
        });
      }
      expect(android("", message)).toEqual(android(title, text));
      for (const prefix of ["", "[Web발신]\n", "[카드알림]\n", "[카드알림]\n하나Pay\n"]) {
        expect(shortcut(prefix + message)).toEqual({
          kind: "Parsed", observationType: type, ...fields, cardEvidence: { companyLabel: "하나", maskedToken: "3x2x" },
        });
      }
    });

  it.each([[approval, approved], [cancellation, cancelled]])("대화방 제목이나 다른 금융 앱의 %s 표시만으로 추정하지 않는다", (title, text) => {
    expect(android(title, text, "com.kakao.talk").kind).not.toBe("Parsed");
    expect(android(title, text, "com.lcacApp").kind).not.toBe("Parsed");
    expect(android("알림", title + "\n" + text, "com.lcacApp").kind).not.toBe("Parsed");
    for (const partial of [title, text, "확인해 줘\n" + title + "\n" + text, title + "\n" + title + "\n" + text]) {
      expect(shortcut(partial).kind).toBe("Rejected");
      expect(android("알림", partial, "com.android.mms").kind).not.toBe("Parsed");
    }
    expect(createAndroidProviderParser().parse({
      source: { packageName: "com.kakao.talk", parserId: "hana-card-parser" },
      notification: { title, text, postedAt }, clockNow: postedAt,
    })).toEqual({ kind: "Ignored", code: "UNSUPPORTED_SOURCE" });
  });

  it.each([
    ["하나카드 결제예정금액", "테*트 님 11월 23일 결제예정금액은 6,300원 입니다."],
    ["결제일 출금내역 안내", "테*트 님 11월 23일 결제대금 6,300원이 출금되었습니다."],
    ["선결제 알림", "테*트 님 11월 23일 가상은행 계좌에서 6,300원이 선결제 되었습니다."],
    ["선결제 알림", "하나2*3*승인 김*동 5,600원 일시불 12/03 14:16 가상 서점 누적415,890원"],
    [approval, "하나2*3*승인 김*동 5,600원 일시불 12/03 14:16 가상 서점 누적415,890원"],
    ["쿠폰만료안내", "마트쿠폰 만료 안내"],
    ["(결제) 0원", approved], ["(결제) -6,300원", approved], ["(결제) 630원…", approved],
    ["(결제) 2,147,483,648원", approved], ["(결제취소) 113,000원", cancelled],
    [cancellation, approved], [approval, cancelled], [approval, approved + "\n" + approved],
    [approval, approved + " / " + approved], [approval, approved.replace("신용", "체크")],
    [approval, approved.replace("3*2*", "****")], [approval, approved.replace("3*2*", "12345")],
    [approval, approved.replace("11.09", "11.31")], [approval, approved.replace("15:16", "24:00")],
    [approval, approved.replace("258,170원", "258,17원")], [approval, approved.replace("일시불", "할부")],
    [cancellation, cancelled.replace("-9,320원", "9,320원")],
    [cancellation, cancelled.replace("-9,320원", "-119,320원")],
    [cancellation, cancelled.replace("가상주유소(주)직영점", "주유소…")],
    ["(할인) 6,300원", approved], [approval, "할인 1,000원"], [approval, approved + "\n" + cancellation + "\n" + cancelled],
    ...["선결제", "카드대금 납부", "본인인증", "결제 거절", "카드 결제 예정", "광고", "할인 안내", "할인", "이벤트", "마…", "12,200원", ""]
      .map(merchant => [approval, approved.replace("예시 문구", merchant)]),
  ])("청구·출금·선결제와 불완전하거나 복수인 내역은 제외한다 (%#)", (title, text) => {
    expect(android(title, text).kind).not.toBe("Parsed");
    const message = title + "\n" + text;
    expect(shortcut("[카드알림]\n" + message).kind).not.toBe("Parsed");
    expect(android("알림", message, "com.kakao.talk").kind).not.toBe("Parsed");
  });
});
