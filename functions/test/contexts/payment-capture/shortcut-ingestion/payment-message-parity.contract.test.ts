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
const festival = "코리요 그랜드 페스티벌  3,500원";
const festivalReceipt = receipt.replace(wallet, festival + "\n희망화성지역화폐_민트 총 보유 잔액 96,500원");
const merchant = "테스트약국";

describe("[IOS-016][ING-007] 같은 원문을 서로 다른 채널로 받는 경우", () => {
  const transit = "[삼성카드]3210\r\n09월접수 후불교통\r\n(버스+지하철+통행료)\r\n합계 23,400원";
  it("[PARSE-SAMSUNG-001] 후불교통 합계는 접수 월을 보존하고 수신일에 한 건으로 해석한다", () => {
    const expected = {
      amountInWon: 23400, merchant: "9월접수 후불교통", occurredLocalDate: "2026-12-15", occurredLocalTime: "17:04",
    };
    expect(android(transit, false)).toEqual({
      kind: "Parsed", payment: { ...expected, type: "approval", cardCompany: "삼성", maskedCardToken: "3210", timeSource: "postedAt" },
    });
    for (const prefix of ["", "[Web발신]\n", "[카드알림]\n삼성카드 승인안내\n"]) {
      expect(shortcut(prefix + transit.replace("09월", "9월"))).toEqual({
        kind: "Parsed", ...expected, observationType: "approval", cardEvidence: { companyLabel: "삼성", maskedToken: "3210" },
      });
    }
  });

  it.each([
    transit.replace("3210", "****"), transit.replace("3210", "32100"),
    transit.replace("09월", "00월"), transit.replace("09월", "13월"),
    transit.replace("접수", "예정"), transit.replace("통행료", "기타"),
    transit.replace("23,400", "0"), transit.replace("23,400", "-100"),
    transit.replace("23,400", "23,40"), transit.replace("23,400", "2,147,483,648"),
    transit.replace("합계", "잔액"), transit + "\n취소", transit + "\n" + transit,
  ])("불완전하거나 잘못된 삼성 후불교통 합계를 등록하지 않는다 (%#)", body => {
    expect(android(body, false).kind).toBe("Ignored");
    expect(shortcut(body).kind).toBe("Rejected");
  });

  it.each(["결제예정", "승인취소", "광고", "카드대금 30,000원"])("후불교통 본문과 충돌하는 제목을 무시하지 않는다 (%s)", title => {
    expect(shortcut("[카드알림]\n" + title + "\n" + transit).kind).toBe("Rejected");
  });

  const kb = "KB국민카드3210 승인\n3,500원 일시불\n12/15 17:04\n테스트약국";
  it.each(["approval", "cancellation"] as const)("국민카드 %s의 카드·금액·거래 시각은 수신 경로와 무관하다", type => {
    const body = type === "approval" ? kb : kb.replace("승인", "승인취소");
    const [title, ...lines] = body.split("\n");
    const app = createAndroidProviderParser().parse({
      source: { packageName: "com.kbcard.cxh.appcard", parserId: "kb-card-parser" },
      notification: { title, textLines: lines, postedAt: receivedAt }, clockNow: receivedAt,
    });
    const expected = { amountInWon: 3500, merchant, occurredLocalDate: "2026-12-15", occurredLocalTime: "17:04" };
    expect(app).toEqual({ kind: "Parsed", payment: { ...expected, type, cardCompany: "국민", maskedCardToken: "3210" } });
    expect(android(body, true)).toEqual(app);
    expect(android(body, false)).toEqual(app);
    for (const prefix of ["", "[Web발신] ", "[카드알림]\n", "[카드알림]\n테스트 대화방\n", "[카드알림]\n\n[Web발신]\n"]) {
      expect(shortcut(prefix + body)).toEqual({
        kind: "Parsed", ...expected, observationType: type, cardEvidence: { companyLabel: "국민", maskedToken: "3210" },
      });
    }
  });

  it.each(["취소 대상 없음", "분할 원승인"])("상호에 적힌 단어로 국민카드 승인·취소를 바꾸지 않는다 (%s)", name => {
    const approval = kb.replace(merchant, name);
    const cancellation = approval.replace("3210 승인", "3210 취소");
    for (const [body, type] of [[approval, "approval"], [cancellation, "cancellation"]]) {
      expect(android(body, false)).toMatchObject({ kind: "Parsed", payment: { type, merchant: name } });
      expect(shortcut("[카드알림]\n" + body)).toMatchObject({ kind: "Parsed", observationType: type, merchant: name });
    }
  });

  it.each([
    kb.replace("3,500", "-3,500"), kb.replace("3,500", "1e3"), kb.replace("3,500", "누적3,500"),
    kb.replace("3210", "****"), kb.replace("3210", "32109"), kb.replace("승인", "거절"),
    kb.replace(merchant, "테스트…"), kb + "\n8,000원", kb + "\n" + kb, kb + "\n인증번호 123456",
    "NH카드1234승인\n누적23,000원\n12/15 17:04\n테스트약국",
    "삼성1234승인 김*은\n3,500원 일시불\n12/15 17:04 테스트약국\n취소",
    "삼성1234승인취소 신청\n3,500원 일시불\n12/15 17:04 테스트약국",
    "삼성1234승인 김*은 취소\n3,500원 일시불\n12/15 17:04 테스트약국",
    "[KB국민카드] **** 김*원님 테스트약국 12/10 이용건 12/15 전체취소(-3,500원)",
  ])("잘못된 카드를 추정하거나 금액 일부만 읽어 지출을 만들지 않는다 (%#)", body => {
    expect(android(body, false).kind).toBe("Ignored");
    expect(android(body, true).kind).toBe("Ignored");
    expect(shortcut(body).kind).toBe("Rejected");
    expect(shortcut("[카드알림]\n대화방\n" + body).kind).toBe("Rejected");
  });

  it.each(["승인취소 안내", "국민카드 승인거절", "(광고)", "누적1,234원", "신한1234승인"])(
    "상충하는 제목을 지우고 국민카드 승인 본문만으로 재시도하지 않는다 (%s)", title => {
    expect(shortcut("[카드알림]\n" + title + "\n" + kb).kind).toBe("Rejected");
    for (const source of [
      { packageName: "com.android.mms", parserId: "sms-card-message-parser" },
      { packageName: "com.kbcard.cxh.appcard", parserId: "kb-card-parser" },
    ]) {
      expect(createAndroidProviderParser().parse({
        source, notification: { title, text: kb, postedAt: receivedAt }, clockNow: receivedAt,
      }).kind).toBe("Ignored");
    }
  });

  it.each([
    [receipt, "경기지역화폐", 3500, "gyeonggi"],
    [festivalReceipt, "경기지역화폐", 3500, "gyeonggi"],
    ["여민전\n결제 완료 3,500원\n테스트약국\n여민전 총 보유 잔액 0원", "세종지역화폐", 3500, "sejong"],
    ["온통대전 체크카드(1357) 승인 6,000원 12/15 17:04 테스트약국 잔액 44,000원", "대전사랑카드", 6000, "daejeon"],
  ] as const)("%s 승인만 보존한다", (body, company, amountInWon, localCurrencyType) => {
    const expected = { merchant, amountInWon, localCurrencyType, occurredLocalDate: "2026-12-15", occurredLocalTime: "17:04" };
    for (const message of ["[카드알림]\n" + body, "[카드알림]\n테스트 대화방\n" + body, "[Web발신]\n" + body]) {
      expect(shortcut(message)).toMatchObject({
        kind: "Parsed", ...expected, observationType: "approval", cardEvidence: { companyLabel: company },
      });
    }
    for (const kakao of [false, true]) {
      expect(android(body, kakao)).toMatchObject({ kind: "Parsed", payment: { ...expected, type: "approval", cardCompany: company } });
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
    festivalReceipt.replace("테스트약국\n", ""),
    festivalReceipt.replace(festival, "코리요 그랜드 페스티벌 350원"),
    festivalReceipt.replace(festival, "코리요 그랜드 페스티벌 3,5,00원"),
    festivalReceipt.replace(festival, "다른 가맹점 3,500원"),
    festivalReceipt.replace(festival, festival + "\n" + festival),
    festivalReceipt.replace("결제 완료", "결제 취소"),
    festivalReceipt.replace("희망화성지역화폐_민트", "여민전"),
    festivalReceipt.split("\n").slice(0, 3).join("\n"),
    festivalReceipt + "\n결제 완료 4,000원\n테스트마트",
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
