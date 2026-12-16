import { describe, expect, it } from "vitest";
import { createAndroidProviderParser } from "../../../../src/contexts/payment-capture/android-payment-ingestion/public";
import { createOwnCardResolutionPolicy } from "../../../../src/contexts/payment-capture/configuration/public";
import { createShortcutCardMessageParser } from "../../../../src/contexts/payment-capture/shortcut-ingestion/public";

const receivedAt = "2026-12-03T14:35:00+09:00";
const hana = "하나2*3*승인 김*동 5,600원 일시불 12/03 14:16 가상 서점 누적415,890원";
const hyundai = "현대 MY BUSINESS 승인\n김*동\n212,000원 일시불\n12/03 14:25\n(주)가상상점\n누적982,470원";

const shortcut = (message: string) => createShortcutCardMessageParser().parse({
  message, receivedAt, zoneId: "Asia/Seoul",
});
const android = (text: string, title = "문자", kakao = false) => createAndroidProviderParser().parse({
  source: kakao
    ? { packageName: "com.kakao.talk", parserId: "kakao-talk-financial-message-parser" }
    : { packageName: "com.samsung.android.messaging", parserId: "sms-card-message-parser" },
  notification: { title, text, postedAt: receivedAt },
  clockNow: receivedAt,
});

describe("[ING-007][IOS-003][PARSE-HANA-001] 하나 한 줄 및 현대 상품명 승인 문자", () => {
  it("하나의 번호와 가맹점을 보존하고 누적액을 제외한다", () => {
    const fields = {
      amountInWon: 5600, occurredLocalDate: "2026-12-03", occurredLocalTime: "14:16", merchant: "가상 서점",
    };
    const sms = "[Web발신]\n" + hana;
    for (const message of [sms, "[카드알림]\n테스트 대화방\n" + sms]) {
      expect(shortcut(message)).toEqual({
        kind: "Parsed", observationType: "approval", ...fields,
        cardEvidence: { companyLabel: "하나", maskedToken: "2x3x" },
      });
    }
    for (const result of [android(sms), android(hana, "테스트 대화방", true)]) {
      expect(result).toEqual({
        kind: "Parsed", payment: { type: "approval", ...fields, cardCompany: "하나", maskedCardToken: "2*3*" },
      });
    }
  });

  it.each([
    ["MY BUSINESS", "(주)가상상점"], ["네이버", "관세(네이버페이)"],
  ])("현대 %s의 명의자와 상품명을 카드번호로 추정하지 않는다", (product, merchant) => {
    const sms = "[Web발신]\r\n" + hyundai.replace("MY BUSINESS", product).replace("(주)가상상점", merchant);
    const fields = { amountInWon: 212000, occurredLocalDate: "2026-12-03", occurredLocalTime: "14:25", merchant };
    const parsed = shortcut(sms);
    expect(shortcut("[카드알림]\n테스트 대화방\n" + sms)).toEqual(parsed);
    expect(shortcut("[카드알림]\n현대카드\n" + sms)).toEqual(parsed);
    expect(parsed).toEqual({
      kind: "Parsed", observationType: "approval", ...fields, cardEvidence: { companyLabel: "현대" },
    });
    expect(android(sms, "현대카드")).toEqual({
      kind: "Parsed", payment: { type: "approval", ...fields, cardCompany: "현대" },
    });
    if (parsed.kind !== "Parsed") throw new Error("문자 해석 실패");
    const cards = [{
      cardId: "registered", ownerMemberId: "owner", cardCompany: "현대", lastFour: "3456", lifecycleState: "active",
    }] as const;
    const resolve = (actingMemberId: string) => createOwnCardResolutionPolicy().resolve({
      actingMemberId, cards, evidence: parsed.cardEvidence,
    });
    expect(resolve("owner")).toMatchObject({ kind: "eligible", canonicalEvidence: { cardId: "registered" } });
    expect(resolve("other")).toEqual({ kind: "unmatched", reason: "CARD_NOT_REGISTERED_FOR_ACTOR" });
  });

  it.each([
    hana.replace("2*3*", "****"), hana.replace("김*동", "***"), hana.replace("5,600", "5,6"),
    hana.replace("5,600", "0"), hana.replace("14:16", "24:01"), hana.replace("가상 서점", "누적 800원"),
    hana.replace("가상 서점", "카페…"), hana.replace("누적415,890원", "누적"), hana.replace("김*동", "보류"),
    hyundai.replace("MY BUSINESS", "카드 신청"), hyundai.replace("김*동\n", ""),
    hyundai.replace("212,000", "0"), hyundai.replace("12/03", "02/30"), hyundai.replace("(주)가상상점", "누적600원"),
    hyundai.replace("누적982,470원", "누적1,96원"), hyundai.replace("김*동", "승인금액"),
    ...[hana, hyundai].flatMap(body => [
      "확인해 줘\n" + body, "가승인\n" + body, "혜택 안내\n" + body, "인증번호 000000\n" + body,
      body.replace("승인", "승인 예정"), body.replace("승인", "승인 거절"), body.replace("승인", "승인취소 신청"),
      body.replace("승인", "승인취소"), body.replace("승인", "부분취소"), body + "\n" + body, body + "\n승인취소",
    ]),
  ])("완료 거래 한 건의 근거가 부족하면 거부한다 (%#)", (body) => {
    expect(shortcut(body).kind).toBe("Rejected");
    expect(android(body).kind).not.toBe("Parsed");
    expect(android(body, "테스트", true).kind).not.toBe("Parsed");
  });

  it.each([hana, hyundai])("문자 제목의 취소·광고·거절을 잘라내지 않는다 (%#)", body => {
    for (const title of ["승인취소", "광고", "승인거절", "결제 예정", "가승인", "예비 승인"]) {
      expect(android(body, title).kind).not.toBe("Parsed");
    }
  });

  it("알림 제목에만 카드사가 포함되면 본문을 보충하지 않는다", () => {
    const [header, ...detail] = hyundai.split("\n");
    expect(android(detail.join("\n"), header).kind).not.toBe("Parsed");
    expect(android(detail.join("\n"), header, true).kind).not.toBe("Parsed");
    expect(shortcut("[카드알림]\n" + hyundai).kind).toBe("Rejected");
  });
});
