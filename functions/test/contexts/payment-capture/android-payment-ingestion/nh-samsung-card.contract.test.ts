import { describe, expect, it } from "vitest";
import { createProviderParserGoldenDriver } from "../../../support/provider-parser-golden-driver";

const nh = { packageName: "nh.smart.nhallonepay", parserId: "nh-pay-parser" };
const samsung = { packageName: "kr.co.samsungcard.mpocket", parserId: "samsung-card-parser" };
const clockNow = "2026-07-19T10:16:00+09:00";

function parse(source: typeof nh, text: string, title = "") {
  return createProviderParserGoldenDriver().parse({
    source, notification: { title, text, postedAt: clockNow }, clockNow,
  });
}

describe("[T-PARSE-001][T-PARSE-002] 농협·삼성 카드 거래의 원금과 취소 근거", () => {
  const nhBody = "NH카드(1*34)승인\n김*은\n12,300원 일시불\n7/19 10:15\n모의 서점";
  const samsungBody = "삼성1*34승인 김*은\n12,300원 일시불\n07/19 10:15 모의 서점";

  it("NH앱의 완전한 승인 제목과 문자 본문에서 같은 결제 한 건을 읽는다", () => {
    const expected = parse(nh, "12,300원\n7/19 10:15\n모의 서점", "NH카드 1*34 승인");
    expect(expected).toMatchObject({
      kind: "Parsed",
      payment: { type: "approval", cardCompany: "농협", maskedCardToken: "1*34",
        amountInWon: 12300, merchant: "모의 서점", occurredLocalTime: "10:15" },
    });
    expect(parse(nh, "[Web발신]\n" + nhBody + "\n총누적230,000원")).toEqual(expected);
    expect(parse(nh, nhBody.replace("승인", "승인 취소") + "\n잔액123,000원"))
      .toMatchObject({ kind: "Parsed", payment: { type: "cancellation", amountInWon: 12300 } });
  });

  it("삼성카드 취소 헤더가 있을 때만 음수 금액을 원금으로 복원한다", () => {
    expect(parse(samsung, samsungBody.replace("승인", "승인 취소").replace("12,300", "-12,300") + "\n누적230,000원"))
      .toMatchObject({ kind: "Parsed", payment: { type: "cancellation", amountInWon: 12300,
        cardCompany: "삼성", maskedCardToken: "1*34", merchant: "모의 서점" } });
  });

  it("제목과 본문에 흩어진 카드번호·동작을 합치지 않는다", () => {
    expect(parse(nh, nhBody.replace("NH카드", ""), "NH카드").kind).toBe("Ignored");
    expect(parse(samsung, samsungBody.split("\n").slice(1).join("\n"), "삼성1*34승인").kind).toBe("Ignored");
  });

  for (const [issuer, source, receipt] of [["농협", nh, nhBody], ["삼성", samsung, samsungBody]] as const) {
    it(issuer + " 취소 안내 제목만으로 승인을 취소 처리하지 않는다", () => {
      expect(parse(source, receipt, "승인취소 안내").kind).toBe("Ignored");
      const cancellation = "[Web발신] " + receipt.replace("승인", "승인취소");
      expect(parse(source, cancellation, "승인취소 안내"))
        .toMatchObject({ kind: "Parsed", payment: { type: "cancellation", amountInWon: 12300 } });
    });

    it.each([
      receipt.replace("12,300원 일시불", "누적230,000원"),
      receipt.replace("12,300원 일시불", "잔액 12,300원"),
      receipt.replace("12,300", "1e3"),
      receipt.replace("12,300", "-12,300"),
      receipt.replace("12,300", "0"),
      receipt.replace("1*34", "****"),
      receipt.replace("1*34", "12345"),
      receipt.replace("승인", "승인 거절"),
      receipt.replace("승인", "승인 예정"),
      receipt.replace("모의 서점", "알수없음"),
      receipt.replace("모의 서점", "모의…"),
      receipt.replace("모의 서점", "누적230,000원"),
      receipt + "\n누적230,000원\n취소",
      receipt + "\n9,000원",
      receipt + "\n" + receipt,
      "(광고)\n" + receipt,
      "인증번호 123456\n" + receipt,
    ])(issuer + " 거래 원금·카드·상태를 확정할 수 없으면 무시한다 (%#)", text => {
      expect(parse(source, text).kind).toBe("Ignored");
    });
  }
});
