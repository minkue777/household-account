import { describe, expect, it } from "vitest";
import { createAndroidProviderParser } from "../../../../src/contexts/payment-capture/android-payment-ingestion/public";
import { createShortcutCardMessageParser } from "../../../../src/contexts/payment-capture/shortcut-ingestion/public";

const receivedAt = "2026-12-15T17:04:11+09:00";
const shortcut = (message: string) => createShortcutCardMessageParser().parse({ message, receivedAt, zoneId: "Asia/Seoul" });
const android = (text: string, kakao: boolean) => createAndroidProviderParser().parse({
  source: kakao
    ? { packageName: "com.kakao.talk", parserId: "kakao-talk-financial-message-parser" }
    : { packageName: "com.android.mms", parserId: "sms-card-message-parser" },
  notification: { title: kakao ? "대화방" : "메시지", text, postedAt: receivedAt },
  clockNow: receivedAt,
});

const wallet = "희망화성지역화폐_특례시기념 총 보유 잔액 96,500원";
const receipt = "결제 완료 3,500원\n테스트약국\n" + wallet;
const merchant = "테스트약국";

describe("[IOS-016][ING-007] 같은 원문을 서로 다른 채널로 받는 경우", () => {
  it.each([
    [receipt, "경기지역화폐", 3500, "gyeonggi", 96500],
    ["여민전\n결제 완료 3,500원\n테스트약국\n여민전 총 보유 잔액 0원", "세종지역화폐", 3500, "sejong", 0],
    ["온통대전 체크카드(1357) 승인 6,000원 12/15 17:04 테스트약국 잔액 44,000원", "대전사랑카드", 6000, "daejeon", 44000],
  ] as const)("%s 승인과 잔액을 보존한다", (body, company, amountInWon, localCurrencyType, balanceAmount) => {
    const balance = { localCurrencyType, amountInWon: balanceAmount };
    const expected = { merchant, amountInWon, localCurrencyType, occurredLocalDate: "2026-12-15", occurredLocalTime: "17:04" };
    for (const message of ["[카드알림]\n" + body, "[카드알림]\n테스트 대화방\n" + body, "[Web발신]\n" + body]) {
      expect(shortcut(message)).toMatchObject({
        kind: "Parsed", ...expected, observationType: "approval", cardEvidence: { companyLabel: company }, balance,
      });
    }
    for (const kakao of [false, true]) {
      expect(android(body, kakao)).toMatchObject({ kind: "Parsed", payment: { ...expected, type: "approval", cardCompany: company }, balance });
    }
  });

  it.each([
    ["신한1234승인 김*원\n3,500원 일시불\n12/15 17:04 테스트약국", "신한"],
    ["네이버페이\n테스트약국에서 3,500원을 결제했습니다.", "네이버페이"],
    ["결제가 완료되었어요\n테스트약국에서 3,500원을 결제했어요.", "카카오페이"],
    ["토스뱅크 체크카드 | 테스트약국\n3,500원 결제", "토스"],
    ["[디지털온누리상품권] 김예시님, 테스트약국에서 3,500원이 결제되었습니다.", "온누리상품권"],
  ])("%s 카드와 간편결제의 사용처와 금액이 같다", (body, company) => {
    for (const message of [body, "[카드알림]\n대화방\n" + body]) {
      expect(shortcut(message)).toMatchObject({
        kind: "Parsed", merchant, amountInWon: 3500, cardEvidence: { companyLabel: company },
      });
    }
    for (const kakao of [false, true]) {
      expect(android(body, kakao)).toMatchObject({ kind: "Parsed", payment: { merchant, amountInWon: 3500, cardCompany: company } });
    }
  });

  it.each([
    "결제 완료 3,500원\n" + wallet,
    "경기지역화폐\n결제 완료 3,500원\n잔액 30,000원",
    "경기지역화폐\n그냥 잔액 30,000원",
    "경기지역화폐\n30,000원 출금\n잔액 812,340원",
    "경기지역화폐\n3,500원 결제해 줘\n테스트약국\n잔액 35,000원",
    "결제 완료 3,500원\n테스트약국\n잔액 96,500원",
    "결제 취소 신청 3,500원\n테스트약국\n" + wallet,
    "결제 완료 3,500원\n테스트약국\n12/15 25:01\n" + wallet,
    receipt + "\n이거 맞아?",
    receipt + "\n" + receipt,
    receipt + "\n인증번호 123456",
    "테스트약국에서 3,500원이 결제되었습니다.",
    "12,000원 보내줘",
  ])("%s 불완전한 알림과 일반 대화에는 지출과 잔액이 모두 없다", body => {
    for (const message of [body, "[카드알림]\n대화방\n" + body]) expect(shortcut(message).kind).toBe("Rejected");
    for (const kakao of [false, true]) expect(android(body, kakao).kind).not.toBe("Parsed");
  });
});
