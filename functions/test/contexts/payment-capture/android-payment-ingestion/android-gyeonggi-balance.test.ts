import { describe, expect, it } from "vitest";
import { androidGyeonggiBalance } from "../../../../src/contexts/payment-capture/android-payment-ingestion/domain/parsers/localCurrencyProviderParsers";

const app = "gov.gyeonggi.ggcard";
const summary = "희망화성지역화폐_민트 총 보유 잔액 96,500원";

describe("경기지역화폐 안드로이드 알림의 잔액", () => {
  it.each([
    ["경기지역화폐\n결제 5,000원\n가맹점파\n07/19 18:00\n잔액 83,000원", 83000],
    ["결제 취소 4,000원\r\n테스트약국\r\n희망화성지역화폐_특례시기념 총 보유 잔액 80,000원", 80000],
    ["결제 완료 3,500원\n테스트약국\n코리요 그랜드 페스티벌  3,500원\n" + summary, 96500],
    ["희망화성지역화폐 총 보유 잔액 0원", 0],
    ["충전 30,000원\n총 보유 잔액 102000원", 102000],
    ["총보유잔액：1,234,567원", 1234567],
    [summary + "\n" + summary, 96500],
  ] as const)("결제액과 구분해 잔액만 읽는다 (%s)", (body, amount) => {
    expect(androidGyeonggiBalance(app, body)).toBe(amount);
  });

  it.each(["com.mobiletoong.gpay", "com.coocon.chakwallet", "com.kakao.talk", "com.android.mms",
    "gov.gyeonggi.ggcard.other", "ios-shortcut", ""])("%s는 같은 내용도 무시한다", packageName => {
    expect(androidGyeonggiBalance(packageName, summary)).toBeUndefined();
  });

  it.each(["-100원", "10.5원", "1,,000원", "12,34원", "2,147,483,648원", "50,000", "원", "1원 2원"])(
    "잘못된 잔액을 거부한다 (%s)", amount => {
      expect(androidGyeonggiBalance(app, "경기지역화폐 총 보유 잔액 " + amount)).toBeUndefined();
    },
  );

  it.each([
    "결제 완료 3,500원\n테스트약국\n인센티브 적립 350원",
    "인센티브 잔액 300원",
    "테스트은행 출금 30,000원 잔액 123,000원",
    "여민전 총 보유 잔액 32,000원",
    "잔액 0원\n" + summary,
    summary + "\n총 보유 잔액 90,000원",
    summary + "\n잔액 12,34원",
  ])("잔액이 없거나 불명확하면 무시한다 (%s)", body => {
    expect(androidGyeonggiBalance(app, body)).toBeUndefined();
  });
});
