import { createAndroidProviderParserApplication } from "../../src/contexts/payment-capture/android-payment-ingestion/application/androidProviderParserApplication";
import { resolvePaymentOccurrenceYear } from "../../src/contexts/payment-capture/intake/public";
import { describe, expect, it } from "vitest";

import type { Firestore } from "firebase-admin/firestore";
import { principalClaimId } from "../../src/adapters/firebase/access/firebasePrincipalMembershipClaim";
import { FirebaseCaptureMembershipResolver, type CaptureMembershipResolver } from "../../src/adapters/firebase/payment-capture/firebaseCaptureMembershipResolver";
import { InMemoryFirestore } from "../support/in-memory-firestore";
import {
  NotificationDiagnosticCallableRejection,
  createNotificationDiagnosticCallableHandler,
} from "../../src/bootstrap/firebaseNotificationDiagnostic";
import { createDiagnosticRetentionApplication } from "../../src/contexts/payment-capture/android-payment-ingestion/application/diagnosticRetentionApplication";
import type { DiagnosticDocumentStore } from "../../src/contexts/payment-capture/android-payment-ingestion/application/ports/out/diagnosticDocumentStore";

type Write = Parameters<DiagnosticDocumentStore["write"]>[0];

function activeMembership(): CaptureMembershipResolver {
  return {
    resolve: async (principalUid) =>
      principalUid === undefined
        ? { kind: "unauthenticated", code: "AUTH_REQUIRED" }
        : {
            kind: "active",
            principalUid,
            householdId: "server-household",
            memberId: "server-member",
          },
  };
}

function payload(packageName = "com.kbcard.kbkookmincard") {
  return {
    packageName,
    title: "KB국민카드",
    text: "새 형식 승인",
    bigText: "새 형식 승인\n30,550원",
    textLines: ["새 형식 승인", "30,550원"],
    fullText: "클라이언트 임의 원문",
    postedAtMillis: 1_768_879_800_000,
  };
}

function recordingDiagnostics(record: Write[]) {
  return createDiagnosticRetentionApplication({
    async write(input) {
      record.push(input);
      return { kind: "Written", diagnosticId: "diagnostic-1" };
    },
  }, createAndroidProviderParserApplication({ resolveOccurrenceYear: resolvePaymentOccurrenceYear }));
}

describe("submitNotificationDiagnostic callable wire", () => {
  it("[ING-005] 가구가 바뀌면 기존 Native 세션의 원문을 새 가구에 저장하지 않는다", async () => {
    const collected: Write[] = [];
    const memory = new InMemoryFirestore();
    const principalUid = "uid";
    memory.seed(`principalMembershipClaims/${principalClaimId(principalUid)}`, {
      principalUid, householdId: "new-house", memberId: "member", lifecycleState: "active",
    });
    const handler = createNotificationDiagnosticCallableHandler({
      memberships: new FirebaseCaptureMembershipResolver(memory as unknown as Firestore),
      diagnostics: recordingDiagnostics(collected),
    });
    const authToken = { hcaClient: "native", hcaCaptureHouseholdId: "old-house", hcaCaptureMemberId: "member" };
    await expect(handler.handle({ principalUid, authToken, data: payload() }))
      .rejects.toMatchObject({ callableCode: "permission-denied" });
    expect(collected).toHaveLength(0);
  });

  const captureFailure = { observationId: "observation.android.failure-1", stage: "SUBMIT", code: "CALLABLE_UNAVAILABLE" };

  it("선택적 전송 실패를 원문에 연결하고 기존 APK의 payload도 계속 허용한다", async () => {
    const collected: Write[] = [];
    const handler = createNotificationDiagnosticCallableHandler({
      memberships: activeMembership(), diagnostics: recordingDiagnostics(collected),
    });
    await handler.handle({ principalUid: "firebase-uid", data: { ...payload(), captureFailure } });
    await handler.handle({ principalUid: "firebase-uid", data: payload() });
    expect(collected[0]?.notification.captureFailure).toEqual(captureFailure);
    expect(collected[1]?.notification).not.toHaveProperty("captureFailure");
  });

  it.each([
    null,
    { ...captureFailure, message: "private exception text" },
    { ...captureFailure, token: "private" },
    { ...captureFailure, observationId: "" },
    { ...captureFailure, observationId: "a".repeat(257) },
    { ...captureFailure, observationId: "private\ntext" },
    { ...captureFailure, stage: "UNKNOWN" },
    { ...captureFailure, code: "arbitrary exception message" },
  ])("실패 진단의 잘못된 값과 임의 정보는 저장하지 않는다: %j", async (failure) => {
    const collected: Write[] = [];
    const handler = createNotificationDiagnosticCallableHandler({
      memberships: activeMembership(), diagnostics: recordingDiagnostics(collected),
    });
    await expect(handler.handle({ principalUid: "firebase-uid", data: { ...payload(), captureFailure: failure } }))
      .rejects.toMatchObject({ callableCode: "invalid-argument" });
    expect(collected).toHaveLength(0);
  });

  it("인증 UID의 활성 membership과 서버 source registry로 actor와 source를 확정한다", async () => {
    const collected: Write[] = [];
    const handler = createNotificationDiagnosticCallableHandler({
      memberships: activeMembership(),
      diagnostics: recordingDiagnostics(collected),
      now: () => "2026-07-21T01:02:03.000Z",
    });

    await expect(
      handler.handle({ principalUid: "firebase-uid", data: payload() }),
    ).resolves.toEqual({
      contractVersion: "notification-diagnostic-response.v1",
      result: {
        kind: "Collected",
        diagnosticId: "diagnostic-1",
        businessOutcome: "Ignored",
      },
    });
    expect(collected).toEqual([
      expect.objectContaining({
        actor: {
          householdId: "server-household",
          memberId: "server-member",
        },
        notification: expect.objectContaining({
          packageName: "com.kbcard.kbkookmincard",
          sourceType: "kb-card",
          parserRejectionCode: "PARSE_FAILED",
          fullText: "KB국민카드\n새 형식 승인\n30,550원",
          postedAtMillis: 1_768_879_800_000,
          collectedAt: "2026-07-21T01:02:03.000Z",
        }),
      }),
    ]);
  });

  it("인증 전에는 payload를 해석하지 않고, actor나 source를 주장하는 필드는 거부한다", async () => {
    let decoded = false;
    const handler = createNotificationDiagnosticCallableHandler({
      memberships: activeMembership(),
      diagnostics: recordingDiagnostics([]),
      decode: () => {
        decoded = true;
        return payload();
      },
    });
    await expect(handler.handle({ data: {} })).rejects.toMatchObject({
      callableCode: "unauthenticated",
      domainCode: "AUTH_REQUIRED",
    });
    expect(decoded).toBe(false);

    const strict = createNotificationDiagnosticCallableHandler({
      memberships: activeMembership(),
      diagnostics: recordingDiagnostics([]),
    });
    await expect(
      strict.handle({
        principalUid: "firebase-uid",
        data: { ...payload(), householdId: "client-household" },
      }),
    ).rejects.toMatchObject({
      callableCode: "invalid-argument",
      domainCode: "UNKNOWN_FIELD",
      details: { path: "$.householdId" },
    });
  });

  it("미등록 package는 저장 대상으로 승격하지 않는다", async () => {
    const collected: Write[] = [];
    const handler = createNotificationDiagnosticCallableHandler({
      memberships: activeMembership(),
      diagnostics: recordingDiagnostics(collected),
    });
    const response = await handler.handle({
      principalUid: "firebase-uid",
      data: payload("com.example.unregistered"),
    });

    expect(response.result).toMatchObject({
      kind: "Skipped",
      reason: "SOURCE_NOT_REGISTERED",
    });
    expect(collected).toHaveLength(0);
  });

  it.each([
    ["com.hyundaicard.appcard", "결제 완료", "12,000원", "SOURCE_NOT_REGISTERED"],
    ["viva.republica.toss", "12,345 걸음", "걸음 달성", "EXCLUDED"],
    ["viva.republica.toss", "1,250 JPY 결제", "토스뱅크 체크카드 | 가승인", "EXCLUDED"],
    ["com.kakao.talk", "친구", "일반 대화", "EXCLUDED"],
    ["com.kakao.talk", "친구", "12,000원 보내줘", "EXCLUDED"],
    ["com.kakao.talk", "친구", "카드 승인 13,900원 나왔어 12/03 14:30", "EXCLUDED"],
    ["com.android.mms", "010-0000-0000", "[Web발신]\n물품 취소 1400원 맞으세요?", "EXCLUDED"],
    ["viva.republica.toss", "null", "", "EXCLUDED"],
    ["com.kakaobank.channel", "알림", "금융 앱의 미지원 형식", "EXCLUDED"],
    ["com.samsung.android.spay", "₩32,100 결제 완료", "가상 과일상점", "EXCLUDED"],
    ["com.android.mms", "친구", "12,000원 보내줘", "EXCLUDED"],
    ["com.kakao.talk", "도시가스", "요금 청구 안내", "EXCLUDED"],
    ["com.android.mms", "친구", "일반 문자", "EXCLUDED"],
    ["gov.gyeonggi.ggcard", "", "테스트약국\n희망화성지역화폐_특례시기념 총 보유 잔액 80,000원", "EXCLUDED"],
    ["com.kbcard.cxh.appcard", "", "", "EXCLUDED"],
    ["com.kbcard.cxh.appcard", "KB Pay", "[KB Pay 사용 알림] 신용 3210 09/14 15:42 3,500원 테스트가게 승인 ", "EXCLUDED"],
    ["com.kbcard.cxh.appcard", "승인", "12,000원", "EXCLUDED"],
    ["com.android.mms", "국민카드", "[Web발신]\n[KB Pay 사용 알림] 신용 3210 09/14 15:42 3,500원 테스트가게 승인", "EXCLUDED"],
  ])("진단 대상이 아닌 %s %s는 전송 실패가 있어도 저장하지 않는다", async (packageName, title, text, reason) => {
    const collected: Write[] = [];
    const handler = createNotificationDiagnosticCallableHandler({
      memberships: activeMembership(), diagnostics: recordingDiagnostics(collected),
    });
    const response = await handler.handle({ principalUid: "firebase-uid", data: {
      ...payload(packageName), title, text, bigText: "", textLines: [], captureFailure,
    } });
    expect(response.result).toMatchObject({ kind: "Skipped", reason });
    expect(collected).toHaveLength(0);
  });

  it.each([
    ["com.kbcard.cxh.appcard", "KB국민카드\n후불교통(신용)\n22건 30,550원\n10/14 결제예정"],
    ["viva.republica.toss", "1,250 JPY 결제\n토스뱅크 체크카드 | TEST STORE"],
    ["com.kakao.talk", "삼성8481승인 김*윤\n78,120원 일시불\n08/08 13:33 테스트매장"],
    ["com.kakao.talk", "하나(4*7*) 김*준님\n일시불 12,340원\n08/08 09:37\n누적 89,000원\n예시 백화점"],
    ["com.kakao.talk", "도시가스요금 청구서\n납부하실 총 금액은 48,210원\n납부마감일은 2026년 8월 15일"],
  ])("파싱에 성공한 %s 원문은 전송 장애가 있어도 저장하지 않는다", async (packageName, text) => {
    const collected: Write[] = [];
    const handler = createNotificationDiagnosticCallableHandler({
      memberships: activeMembership(), diagnostics: recordingDiagnostics(collected),
    });
    const response = await handler.handle({ principalUid: "firebase-uid", data: {
      ...payload(packageName), title: "", text, bigText: "", textLines: [], captureFailure,
      postedAtMillis: Date.parse("2026-08-08T13:35:00+09:00"),
    } });
    expect(response.result).toMatchObject({ kind: "Skipped", reason: "PARSED" });
    expect(collected).toHaveLength(0);
  });

  it.each([
    ["com.kbcard.kbkookmincard", "승인", "12,000원", "PARSE_FAILED"],
    ["com.android.mms", "KB Pay", "새 형식 승인 12,000원", "NOT_COMPLETED_PAYMENT"],
    ["com.android.mms", "국민카드", "새 형식 승인 12,000원 [KB Pay 사용 알림]", "NOT_COMPLETED_PAYMENT"],
    ["com.android.mms", "새 카드", "승인 12,000원", "NOT_COMPLETED_PAYMENT"],
    ["com.kakao.talk", "도시가스", "도시가스 청구 12,000원", "PARSE_FAILED"],
    ["com.kakao.talk", "대화방", "하나(4*7*) 김*준님\n일시불 12,340원\n08/08 09:37\n누적 89,000원", "PARSE_FAILED"],
  ])("파서가 해석하지 못한 %s 알림은 서버의 실패 사유와 원문을 남긴다", async (packageName, title, text, code) => {
    const collected: Write[] = [];
    const handler = createNotificationDiagnosticCallableHandler({
      memberships: activeMembership(), diagnostics: recordingDiagnostics(collected),
    });
    const response = await handler.handle({ principalUid: "firebase-uid", data: {
      ...payload(packageName), title, text, bigText: "", textLines: [],
    } });
    expect(response.result.kind).toBe("Collected");
    expect(collected).toHaveLength(1);
    expect(collected[0].notification).toMatchObject({
      parserRejectionCode: code, fullText: [title, text].join("\n"),
    });
  });

  it("선택되지 않은 본문에 인증번호가 섞여도 저장하지 않고 진단 플래그 주입도 거부한다", async () => {
    const collected: Write[] = [];
    const handler = createNotificationDiagnosticCallableHandler({
      memberships: activeMembership(), diagnostics: recordingDiagnostics(collected),
    });
    const request = { principalUid: "firebase-uid", data: { ...payload(), text: "인증 번호 123456" } };
    await expect(handler.handle(request)).resolves.toMatchObject({
      result: { kind: "Skipped", parserCode: "SENSITIVE_CONTENT" },
    });
    await expect(handler.handle({ ...request, data: { ...request.data, notificationDiagnostics: true } }))
      .rejects.toMatchObject({ domainCode: "UNKNOWN_FIELD" });
    expect(collected).toHaveLength(0);
  });

  it("validation 오류는 callable invalid-argument로 보존한다", async () => {
    const handler = createNotificationDiagnosticCallableHandler({
      memberships: activeMembership(),
      diagnostics: recordingDiagnostics([]),
    });
    await expect(
      handler.handle({
        principalUid: "firebase-uid",
        data: { ...payload(), postedAtMillis: -1 },
      }),
    ).rejects.toBeInstanceOf(NotificationDiagnosticCallableRejection);
    await expect(
      handler.handle({
        principalUid: "firebase-uid",
        data: { ...payload(), postedAtMillis: -1 },
      }),
    ).rejects.toMatchObject({
      callableCode: "invalid-argument",
      domainCode: "POSTED_AT_INVALID",
      details: { path: "$.postedAtMillis" },
    });
  });
});
