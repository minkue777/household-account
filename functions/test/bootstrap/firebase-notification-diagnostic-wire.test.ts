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

function payload(packageName = "com.kbcard.cxh.appcard") {
  return {
    packageName,
    title: "KB국민카드",
    text: "후불교통(신용)",
    bigText: "후불교통(신용)\n22건 30,550원\n10/14 결제예정",
    textLines: ["후불교통(신용)", "22건 30,550원", "10/14 결제예정"],
    fullText: "KB국민카드\n후불교통(신용)\n22건 30,550원\n10/14 결제예정",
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
          packageName: "com.kbcard.cxh.appcard",
          sourceType: "kb-card",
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
    ["viva.republica.toss", "12,345 걸음", "걸음 달성", "NOT_PARSED"],
    ["com.kakao.talk", "친구", "일반 대화", "NOT_PARSED"],
    ["com.kakao.talk", "도시가스", "요금 청구 안내", "NOT_PARSED"],
    ["com.kbcard.cxh.appcard", "승인", "12,000원", "NOT_PARSED"],
  ])("파싱할 수 없는 %s %s의 원문은 전송 실패가 있어도 저장하지 않는다", async (packageName, title, text, reason) => {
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
    ["viva.republica.toss", "1,250 JPY 결제\n토스뱅크 체크카드 | TEST STORE"],
    ["com.kakao.talk", "삼성8481승인 김*윤\n78,120원 일시불\n08/08 13:33 테스트매장"],
    ["com.kakao.talk", "도시가스요금 청구서\n납부하실 총 금액은 48,210원\n납부마감일은 2026년 8월 15일"],
    ["gov.gyeonggi.ggcard", "테스트약국\n희망화성지역화폐_특례시기념 총 보유 잔액 80,000원"],
  ])("실제 파서에 성공한 %s 원문만 재구성한다", async (packageName, text) => {
    const collected: Write[] = [];
    const handler = createNotificationDiagnosticCallableHandler({
      memberships: activeMembership(), diagnostics: recordingDiagnostics(collected),
    });
    const response = await handler.handle({ principalUid: "firebase-uid", data: {
      ...payload(packageName), title: "", text, bigText: "", textLines: [], fullText: "다른 내용",
      postedAtMillis: Date.parse("2026-08-08T13:35:00+09:00"),
    } });
    expect(response.result.kind).toBe("Collected");
    expect(collected[0]?.notification.fullText).toBe(text);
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
