import { describe, expect, it } from "vitest";
import { resolvePaymentOccurrenceYear } from "../../../../src/contexts/payment-capture/intake/public";
import { parsePaymentSchedule } from "../../../../src/contexts/payment-capture/android-payment-ingestion/domain/parsers/paymentSchedule";

const today = "2026-12-09T10:20:00+09:00";
const parse = (body: string, postedAt = today, title = "") => parsePaymentSchedule({
  title, body, postedAt, clockNow: "2028-09-01T00:00:00Z", resolveOccurrenceYear: resolvePaymentOccurrenceYear,
});
const lotte = "[Web발신]\n[롯데카드]12/19출금예정89,870원";
const kakaoCard = "[현대카드] 결제예정 금액 사전 안내\n20일은 현대카드 이용 금액 결제일입니다.\n" +
  "[결제 정보]\n- 결제금액 : 345,600원 (7일 기준)";
const kbank = "윤*하님\n대출금9,000,000원\n납입액 65,100원\n12월18일 출금예정";
const mortgage = "주택담보대출(3821)의 원리금 납입일은 2026.12.16입니다.\n납입예정금액: 320,050원 (발송일자 기준)";
const telecom = "<제목: 12월 SKT 요금안내서>\n[Web발신]\n【SKT 2026년 12월 요금안내서】\n" +
  "고객님의 2026년 12월 납부하실 금액은 총 28,900원 입니다.\n작성일자 : 2026.12.1.\n" +
  "통신서비스요금 : 39,000원\n기타요금 : -10,100원\n[납부정보]\n◆ 자동납부 : 가상은행 27일 인출 예정";
const tax = "[Web발신]\n[안성시] 윤*하님 2026년 12월 지방세 고지\n- 납부금액 : 84,300원\n- 납부기한 : 12.29";

describe("[PARSE-COMMON-001] 결제 예정 알림 분류", () => {
  it.each([
    [lotte, "롯데카드", 89_870, "2026-12-19"],
    ["[현대카드] 윤*하님 12/15결제금액 421,580원(12/07기준)", "현대카드", 421_580, "2026-12-15"],
    ["[KB국민카드]윤*하님 12/22 카드대금 622,400원(12/05기준)", "KB국민카드", 622_400, "2026-12-22"],
    ["[롯데카드]01/15출금예정60,000원", "롯데카드", 60_000, "2027-01-15"],
    ["하나카드 결제예정금액\n윤*하 님 12월 14일 결제예정금액은 214,370원 입니다.", "하나카드", 214_370, "2026-12-14"],
    [kakaoCard, "현대카드", 345_600, "2026-12-20"],
    ["[롯데법인] 윤*하님 12/04기준 97,000원 12/21 결제예정(가상은행)", "롯데법인", 97_000, "2026-12-21"],
  ] as const)("카드대금 기준일과 출금 예정일을 구분한다 (%#)", (body, issuer, amountInWon, dueDate) => {
    expect(parse(body)).toMatchObject({ type: "cardBill", issuer, amountInWon, dueDate });
  });

  it.each([
    ["<제목:‎ 대출‎ 원리금‎ 납입일‎ 안내>\n[Web발신]\n[카카오뱅크]\n윤*하님 " +
      mortgage.replace("의 원리금", "의 다음 원리금"), "주택담보대출(3821) 원리금 납입", 320_050, "2026-12-16"],
    ["대출 원리금 320,050원 납입 예정\n" + mortgage, "주택담보대출(3821) 원리금 납입", 320_050, "2026-12-16"],
    ["신용대출(7132)의 이자 납입일은 2026.12.30 입니다.\r\n납입예정금액: 43,150원 (5%, 발송일자 기준)",
      "신용대출(7132) 이자 납입", 43_150, "2026-12-30"],
    ["[카카오뱅크]\n윤*하님 내일은 신용대출(7132)의 이자 납입일입니다.\n- 납입일 : 2026.12.10\n- 납입예정금액 : 42,430원",
      "신용대출(7132) 이자 납입", 42_430, "2026-12-10"],
    [kbank, "대출 원리금 납입", 65_100, "2026-12-18"],
    ["[롯데Cap 결제일안내]\n윤*하님 12월 22일(화) 3회차 자동이체 출금일 입니다.\n" +
      "■상품명 : 가상 대출\n■대출번호 : 123456789012\n■금액 : 135,700원\n■자동이체은행 : 가상은행",
      "가상 대출 납입", 135_700, "2026-12-22"],
  ] as const)("대출금 총액과 납입할 원리금 또는 이자를 구분한다 (%#)", (body, title, amountInWon, dueDate) => {
    expect(parse(body)).toMatchObject({ type: "loan", title, amountInWon, dueDate });
  });

  it("대출 실행일에는 상환 주기의 다음 날짜만 반환하고 대출 원금과 만기일을 쓰지 않는다", () => {
    const body = "[케이뱅크] 대출이 실행되었습니다\n- 대출금 : 8,000,000원\n- 만기일 : 2027년 12월 9일\n- 대출납입기일 : 매월 9일";
    expect(parse(body)).toEqual({ type: "loan", issuer: "케이뱅크", dueDate: "2027-01-09", title: "대출 원리금 납입" });
  });

  it("통신 요금은 청구 월의 자동납부일과 총액만 읽는다", () => {
    expect(parse(telecom)).toEqual({ type: "bill", title: "통신요금 자동납부", issuer: "SKT",
      amountInWon: 28_900, dueDate: "2026-12-27" });
  });

  it("지방세 납부기한과 금액을 읽는다", () => {
    expect(parse(tax)).toMatchObject({ type: "bill", title: "세금 납부", dueDate: "2026-12-29", amountInWon: 84_300 });
  });

  it("내일 이용료 안내는 서울 기준 다음 날로 잡고 금액을 추측하지 않는다", () => {
    expect(parse("출금 안내\n내일은 가상뮤직 이용료 나가는 날이에요.", "2026-12-30T16:00:00Z"))
      .toEqual({ type: "reminder", title: "가상뮤직 이용료", dueDate: "2027-01-01" });
  });

  it("일자만 있으면 다음 달 및 연말 경계를 처리한다", () => {
    expect(parse(kakaoCard, "2026-12-29T10:00:00+09:00")?.dueDate).toBe("2027-01-20");
  });

  it("대화방 제목을 납입액이나 금융기관으로 사용하지 않는다", () => {
    const expected = { type: "loan", issuer: "케이뱅크", amountInWon: 65_100, dueDate: "2026-12-18" };
    expect(parse("[카드알림]\n테스트방\n" + kbank)).toMatchObject(expected);
    expect(parse("어느은행\n" + kbank, today, "어느은행")).toMatchObject(expected);
    expect(parse("[카드알림]\n납입액 32,000원\n" + kbank.replace("납입액 65,100원\n", ""))).toBeUndefined();
  });

  it("단축어에서 제목이 비어 있어도 본문의 첫 줄을 보존한다", () => {
    const body = "[롯데카드]01/08출금예정68,720원";
    expect(parse("[카드알림]\r\n\r\n" + body)).toEqual(parse(body));
    expect(parse("[카드알림]\n" + body + "\n안내")).toBeUndefined();
  });

  it.each([
    "[가상가스] 윤*하 고객님 이번 달 납부하실 금액은 53,120원입니다.",
    "요금납부 81,200원 출금 실패\n잔액이 부족하여 일부 금액만 납부 되었어요.",
    "오늘 납부 예정\n오늘 하나카드에서 83,240원 출금할 예정이에요.",
    "내일 2건의 토스뱅크 자동이체가 있어요. 잔액을 확인해보세요.",
    "[현대카드] 윤*하님 12/07 182,340원이 입금되었습니다",
    "윤*하 님 12월 11일 결제대금 189,900원이 출금되었습니다.",
    "KB국민카드 윤*하님 12/01 08:20 카드대금 68,300원 결제완료",
    "[롯데카드] 12/08 99,000원 출금완료",
    "이자납부완료\n마이너스대출의 이자 8,600원을 냈어요.",
    "KB국민카드\n후불교통(신용)\n3건 4,500원\n12/18 결제예정",
    "[Web발신]\n가상 통신요금 자동이체\n43,500원(1건) 승인\n김*지 롯데1*2*\n12/09",
    "인증번호 543210\n" + lotte, "(광고)\n" + lotte, lotte + "\n" + lotte, lotte + "\n결제 실패",
    lotte.replace("89,870", "0"), lotte.replace("89,870", "89,87"), lotte.replace("12/19", "02/31"),
    kbank.replace("납입액 65,100원", ""), kbank.replace("65,100", "-500"),
    mortgage.replace("2026.12.16", "2026.11.31"), mortgage.replace("2026.12.16", "2026.11.30"),
    mortgage.replace("2026.12.16", "2026.12.16.20"), mortgage.replace("납입예정금액", "납입액"),
    mortgage.replace("입니다.", "입니다.\n신용대출(5678)의 이자 납입일은 2026.12.21입니다."),
    kakaoCard.replace("[결제 정보]", "18일은 현대카드 이용 금액 결제일입니다.\n[결제 정보]"),
    telecom.replace("27일 인출 예정", "잔액 부족"), tax.replace("12.29", "99.55"),
    telecom.replace("총 28,900원", "총 18,900원\n2026년 12월 납부하실 금액은 총 28,900원"),
    tax.replace("12월", "16월"), lotte + "\n" + tax,
  ])("예정 근거 없는 거래·실패·복수 또는 손상된 통지는 일정으로 분류하지 않는다 (%#)", body => {
    expect(parse(body)).toBeUndefined();
  });

  it("알림 제목에서 빠진 결제일이나 금액을 보완하지 않는다", () => {
    expect(parse("내용이 생략되었습니다.", today, lotte)).toBeUndefined();
  });
});
