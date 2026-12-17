import { describe, expect, it } from "vitest";
import { createDiagnosticRetentionDriver } from "../../../support/diagnostic-retention-driver";

export interface DiagnosticActorFixture {
  householdId: string;
  memberId: string;
}

export interface DiagnosticNotificationFixture {
  packageName: string;
  sourceType: string;
  title: string;
  text: string;
  bigText: string;
  textLines: readonly string[];
  fullText: string;
  postedAtMillis: number;
  collectedAt: string;
}

export type DiagnosticCollectionResult =
  | { kind: "Collected"; diagnosticId: string; businessOutcome: "Accepted" | "Ignored" }
  | {
      kind: "Skipped";
      reason: "ACTOR_REQUIRED" | "SOURCE_NOT_REGISTERED" | "PARSED" | "EXCLUDED";
      businessOutcome: "Accepted" | "Ignored";
    }
  | {
      kind: "BestEffortFailure";
      code: "DIAGNOSTIC_WRITE_FAILED";
      businessOutcome: "Accepted" | "Ignored";
    };

export interface DiagnosticDocumentView extends DiagnosticNotificationFixture {
  diagnosticId: string;
  householdId: string;
  memberId: string;
}

export interface DiagnosticRetentionState {
  documents: readonly DiagnosticDocumentView[];
}

export interface DiagnosticRetentionContractSubject {
  collect(input: {
    actor?: DiagnosticActorFixture;
    notification: DiagnosticNotificationFixture;
    businessOutcome: "Accepted" | "Ignored";
    storageOutcome?: "success" | "failure";
    unrelatedSecrets?: {
      authToken: string;
      fcmFid: string;
      householdAccessKey: string;
    };
  }): Promise<DiagnosticCollectionResult>;
  state(at: string): Promise<DiagnosticRetentionState>;
}

export function createSubject(): DiagnosticRetentionContractSubject {
  return createDiagnosticRetentionDriver();
}

const notification = (): DiagnosticNotificationFixture => ({
  packageName: "com.kbcard.kbkookmincard",
  sourceType: "kb-card",
  title: "KB국민카드",
  text: "새 형식 승인",
  bigText: "새 형식 승인\n30,550원",
  textLines: ["새 형식 승인", "30,550원"],
  fullText: "KB국민카드\n새 형식 승인\n30,550원",
  postedAtMillis: 1_768_879_800_000,
  collectedAt: "2026-07-20T10:00:00+09:00",
});

const member = (): DiagnosticActorFixture => ({
  householdId: "household-1",
  memberId: "member-1",
});

describe("임시 알림 원문 진단 Adapter 공개 계약", () => {
  it("[ING-005] KB Pay 사용 알림 표지는 선택한 본문에서만 확인한다", async () => {
    const subject = createSubject();
    const kbPay = "[KB Pay 사용 알림] 신용 3210 09/14 15:42 3,500원 테스트가게 승인";
    const sms = { ...notification(), packageName: "com.android.mms", title: "발신자", text: kbPay, bigText: "" };
    const collect = (textLines: string[]) => subject.collect({
      actor: member(), notification: { ...sms, textLines }, businessOutcome: "Ignored",
    });
    expect(await collect([])).toMatchObject({ kind: "Skipped", reason: "EXCLUDED" });
    expect(await collect(["새 형식 승인 4,200원"])).toMatchObject({ kind: "Collected" });
    expect((await subject.state(sms.collectedAt)).documents).toMatchObject([{ fullText: "발신자\n새 형식 승인 4,200원" }]);
  });

  it("[T-DIAG-001][ING-005] 삼성 후불교통 합계를 읽으면 실패 진단에 문자를 남기지 않는다", async () => {
    const subject = createSubject();
    const title = "삼성카드 승인안내";
    const text = "[삼성카드]3210\r\n09월접수 후불교통\r\n(버스+지하철+통행료)\r\n합계 23,400원";
    const collectedAt = "2026-10-01T09:00:00+09:00";
    const result = await subject.collect({
      actor: member(), businessOutcome: "Accepted",
      notification: {
        packageName: "com.samsung.android.messaging", sourceType: "sms-card-message",
        title, text, bigText: "", textLines: [], fullText: title + "\n" + text,
        postedAtMillis: Date.parse(collectedAt), collectedAt,
      },
    });
    expect(result).toEqual({ kind: "Skipped", reason: "PARSED", businessOutcome: "Accepted" });
    expect((await subject.state(collectedAt)).documents).toEqual([]);
  });

  it.each([
    { name: "actor 없음", actor: undefined, reason: "ACTOR_REQUIRED" },
    {
      name: "household 식별자 없음",
      actor: { ...member(), householdId: "   " },
      reason: "ACTOR_REQUIRED",
    },
    {
      name: "member 식별자 없음",
      actor: { ...member(), memberId: "" },
      reason: "ACTOR_REQUIRED",
    },
    {
      name: "미등록 source",
      actor: member(),
      reason: "SOURCE_NOT_REGISTERED",
    },
  ] as const)(
    "[T-DIAG-001][ING-005] $name 입력은 진단 문서를 만들지 않는다",
    async ({ actor, reason }) => {
      const subject = createSubject();

      expect(
        await subject.collect({
          actor,
          notification: reason === "SOURCE_NOT_REGISTERED"
            ? { ...notification(), packageName: "com.example.unregistered" }
            : notification(),
          businessOutcome: "Accepted",
        }),
      ).toEqual({
        kind: "Skipped",
        reason,
        businessOutcome: "Accepted",
      });
      expect((await subject.state("2036-07-20T10:00:00+09:00")).documents).toEqual([]);
    },
  );

  it("[T-DIAG-001][ING-005][DEC-047] 파싱이 실패한 동일 원문도 별도 진단 요청이면 TTL 없이 각각 보존한다", async () => {
    const subject = createSubject();
    const input = {
      actor: member(),
      notification: notification(),
      businessOutcome: "Accepted" as const,
    };

    expect((await subject.collect(input)).kind).toBe("Collected");
    expect((await subject.collect(input)).kind).toBe("Collected");

    const state = await subject.state("2036-07-20T10:00:00+09:00");
    expect(state.documents).toHaveLength(2);
    expect(state.documents[0]).toMatchObject(notification());
    expect(state.documents[1]).toMatchObject(notification());
    expect(state.documents[0].diagnosticId).not.toBe(state.documents[1].diagnosticId);
  });

  it.each(["Accepted", "Ignored"] as const)(
    "[T-DIAG-001][ING-005] 진단 저장 실패는 $s 업무 결과를 바꾸지 않는다",
    async (businessOutcome) => {
      const subject = createSubject();

      const result = await subject.collect({
        actor: member(),
        notification: notification(),
        businessOutcome,
        storageOutcome: "failure",
      });

      expect(result).toEqual({
        kind: "BestEffortFailure",
        code: "DIAGNOSTIC_WRITE_FAILED",
        businessOutcome,
      });
      expect((await subject.state("2026-07-20T10:01:00+09:00")).documents).toEqual([]);
    },
  );

  it("[T-DIAG-001][ING-005][DEC-047] 원문·파싱 실패 사유·actor scope·수집 시각만 정확히 보존한다", async () => {
    const subject = createSubject();
    const result = await subject.collect({
      actor: member(),
      notification: notification(),
      businessOutcome: "Ignored",
    });
    if (result.kind !== "Collected") throw new Error("진단 문서가 필요합니다.");

    expect((await subject.state("2036-07-20T10:00:00+09:00")).documents).toEqual([
      {
        diagnosticId: result.diagnosticId,
        householdId: "household-1",
        memberId: "member-1",
        parserRejectionCode: "PARSE_FAILED",
        ...notification(),
      },
    ]);
  });

  it("[T-DIAG-001][ING-005] 별도 인증·전달 Secret은 진단 문서에 추가하지 않는다", async () => {
    const subject = createSubject();
    await subject.collect({
      actor: member(),
      notification: notification(),
      businessOutcome: "Accepted",
      unrelatedSecrets: {
        authToken: "secret-auth-token",
        fcmFid: "secret-fid",
        householdAccessKey: "secret-household-key",
      },
    });

    const [document] = (await subject.state("2026-07-20T10:01:00+09:00")).documents;
    expect(document).not.toHaveProperty("authToken");
    expect(document).not.toHaveProperty("fcmFid");
    expect(document).not.toHaveProperty("householdAccessKey");
  });

});
