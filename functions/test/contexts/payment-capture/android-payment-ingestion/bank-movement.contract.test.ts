import { describe, expect, it } from "vitest";
import { parseBankMovement } from "../../../../src/contexts/payment-capture/android-payment-ingestion/domain/parsers/bankMovement";
import { resolvePaymentOccurrenceYear } from "../../../../src/contexts/payment-capture/intake/public";

const sms = "com.samsung.android.messaging";
const kakao = "com.kakaobank.channel";
const toss = "viva.republica.toss";
const sol = "com.shinhan.sbanking";
const kbank = "com.kbankwith.smartbank";
const postedAt = "2027-01-01T00:15:13+09:00";

function parse(source: string | undefined, body: string, title = "", ownerName?: string) {
  return parseBankMovement({ title, body, postedAt, clockNow: "2027-01-02T03:15:00Z", resolveOccurrenceYear: resolvePaymentOccurrenceYear }, source, ownerName);
}

const kb = "[Web발신]\n[KB]12/31 18:42\n987654**321\n우리마트\n출금\n20,700\n잔액180,000";
const business = "출금 61,900원\n보통통장(1592) → (주)한빛문구\r\n잔액 301,700원";
const toll = "내 토스뱅크 통장에서 42,600원이 출금됐어요. ";
const own = "이*나 → 사업자통장(7012)\n잔액 32,000원";

describe("[T-PARSE-001] 은행 입출금", () => {
  it("문자의 은행·시각·금액을 읽고 계좌 번호는 내보내지 않는다", () => {
    const result = parse(sms, "국민은행\n" + kb, "국민은행");
    expect(result).toMatchObject({
      bank: "KB국민은행", type: "expense", merchant: "우리마트", amountInWon: 20_700,
      balanceInWon: 180_000, direction: "out", occurredLocalDate: "2026-12-31", occurredLocalTime: "18:42",
    });
    expect(JSON.stringify(result)).not.toContain("987654");
    expect(parse(undefined, kb)).toEqual(result);
    expect(parse("com.google.android.apps.messaging", "[Web발신]\n[신한은행]12/31\n21:18:05\n[125-***-888888]\n출금\n4,120원\n(이하나)"))
      .toMatchObject({ bank: "신한은행", type: "transfer", amountInWon: 4120, merchant: "이하나", occurredLocalTime: "21:18" });
  });

  it("패키지 또는 본문에 은행명이 있는 경우에만 계좌에서 출금된 금액을 읽는다", () => {
    const result = parse(kakao, business);
    expect(result).toMatchObject({
      type: "expense", amountInWon: 61_900, merchant: "(주)한빛문구", occurredLocalDate: "2027-01-01", occurredLocalTime: "00:15",
      accountLabel: "카카오뱅크 보통통장(1592)", balanceInWon: 301_700, direction: "out",
    });
    expect(parse(undefined, "[카드알림]\n카카오뱅크\n" + business)).toEqual(result);
    expect(parse(undefined, business)).toBeUndefined();
    expect(parse("com.kakao.talk", "카카오뱅크\n" + business)).toBeUndefined();
    expect(parse(toss, "카카오뱅크\n" + business)).toBeUndefined();
    expect(parse(kakao, business, "케이뱅크")).toBeUndefined();
    expect(parse(kakao, "[Web발신]\n" + business)).toBeUndefined();
    expect(parse(sms, "카카오뱅크\n" + business)).toBeUndefined();
  });

  it("분리된 제목을 복구하고 본인·개인 송금과 카드대금을 수입·지출에서 제외한다", () => {
    expect(parse(kakao, own, "입금 12,000원", "이하나")).toMatchObject({ type: "transfer", direction: "in", category: "이체" });
    expect(parse(kakao, own.replace("이*나", "가상회사"), "입금 12,000원", "가상회사")).toMatchObject({ type: "transfer" });
    expect(parse(kakao, "사업자통장(3221) → 신한카드\n잔액 0원", "출금 7,900원"))
      .toMatchObject({ type: "transfer", category: "카드대금", balanceInWon: 0 });
    expect(parse(toss, "내 토스뱅크 통장 → 삼성카드", "요금납부 18,400원 출금"))
      .toMatchObject({ amountInWon: 18_400, type: "transfer", merchant: "삼성카드", category: "카드대금" });
    expect(parse(toss, "이하나(매장) → 내 토스뱅크 통장", "61,700원 입금", "이하나"))
      .toMatchObject({ type: "transfer", direction: "in", bank: "토스뱅크" });
    expect(parse(toss, "내 토스뱅크 통장 → 이하나 (주택대출 개인통장4321)", "8,900원 자동이체"))
      .toMatchObject({ type: "transfer", direction: "out", merchant: "이하나" });
  });

  it("카카오뱅크 정산과 정기이자, 대출상환을 구별한다", () => {
    expect(parse(kakao, own.replace("이*나", "간편결제정산"), "입금 12,000원"))
      .toMatchObject({ type: "income", category: "수입", merchant: "간편결제정산" });
    expect(parse(kakao, "오늘은 정기이자 받는 날!\n저축통장(3021)에 249원이 입금되었어요."))
      .toMatchObject({ type: "income", direction: "in", merchant: "정기이자", amountInWon: 249 });
    expect(parse(kakao, business.replace("(주)한빛문구", "대출상환(1212)")))
      .toMatchObject({ type: "expense", category: "대출상환" });
  });

  it("신한 SOL 거래 시각과 케이뱅크 대출 실행·이자 납부 및 개인 이체를 구별한다", () => {
    expect(parse(sol, "5,600원 김하늘 입출금(8123)\n12.31 18:22", "출금"))
      .toMatchObject({ type: "transfer", merchant: "김하늘", occurredLocalTime: "18:22", accountLabel: "신한은행 입출금(8123)" });
    const loan = "케이뱅크\n입금 240,000원\n대출실행 ( 원금 ) | 급여통장(3821)\n잔액 781,200원";
    expect(parse(kbank, loan)).toMatchObject({
      type: "transfer", direction: "in", merchant: "대출실행(원금)", category: "대출", amountInWon: 240_000, balanceInWon: 781_200,
    });
    const out = loan.replace("입금", "출금");
    expect(parse(kbank, out.replace("대출실행 ( 원금 )", "김하늘"))).toMatchObject({ type: "transfer", direction: "out" });
    expect(parse(kbank, out.replace("대출실행 ( 원금 )", "대출이자상환"))).toMatchObject({ type: "expense", category: "이자" });
  });

  it("토스 납부 완료만 처리하고 통신요금 앞 전화번호는 제외한다", () => {
    expect(parse(toss, "신용대출의 이자 8,120원을 냈어요.", "이자납부완료"))
      .toMatchObject({ type: "expense", category: "이자", amountInWon: 8120, merchant: "신용대출 이자" });
    expect(parse(toss, toll + "01012341234SKT", "요금납부 출금"))
      .toMatchObject({ type: "expense", category: "통신", merchant: "SKT", amountInWon: 42_600 });
    expect(parse(toss, toll + "신한카드자동이체", "요금납부 출금"))
      .toMatchObject({ type: "transfer", category: "카드대금", merchant: "신한카드자동이체" });
    expect(parse(toss, toll + "국민카드 자동납부", "요금납부 출금"))
      .toMatchObject({ type: "transfer", category: "카드대금" });
  });

  it.each(["승인", "취소", "출금 실패", "예정", "OTP", "인증번호", "(광고)", "입금 요청", "회원번호 123456789"])(
    "[T-PARSE-002] %s 문구와 거래를 합쳐 기록하지 않는다", prefix => {
      expect(parse(kakao, business, prefix)).toBeUndefined();
      expect(parse(kakao, business.replace("(주)한빛문구", prefix))).toBeUndefined();
    },
  );

  it("발신번호와 관계없이 같은 입출금 본문을 분류한다", () => {
    expect(parse(sms, "010-1234-5678\n" + kb, "010-1234-5678")).toEqual(parse(sms, kb));
    expect(parse(sms, kb, "010-1234-5678")).toMatchObject({ direction: "out", amountInWon: 20700 });
  });

  it("[T-PARSE-002] 잘못된 금액·시간·취합 알림과 지역화폐를 제외한다", () => {
    for (const invalid of ["0", "5,60", "-124", "9,999,999,999"]) {
      expect(parse(kakao, business.replace("61,900", invalid))).toBeUndefined();
    }
    expect(parse(sms, kb.replace("12/31", "02/31"))).toBeUndefined();
    expect(parse(kakao, business + "\n" + business)).toBeUndefined();
    expect(parse(kakao, business.replace("(주)한빛문구", "경기지역화폐 충전"))).toBeUndefined();
    expect(parse(kakao, business.replace("(주)한빛문구", "123-456-7890"))).toBeUndefined();
    expect(parse(kakao, business.replace("보통통장", "통장 123 456"))).toBeUndefined();
    expect(parse(sms, kb.replace("987654**321", "-----------"))).toBeUndefined();
    expect(parse(toss, "잔액 34,300원", "출금 1,000원")).toBeUndefined();
  });
});
