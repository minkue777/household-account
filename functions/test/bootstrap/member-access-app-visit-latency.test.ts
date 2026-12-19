import type * as firestore from "firebase-admin/firestore";
import { describe, expect, it, vi } from "vitest";
import { logger } from "firebase-functions";

import { createMemberAccessHouseholdCommandHandlers } from "../../src/bootstrap/commands/memberAccessHouseholdCommandHandlers";
import type {
  HouseholdCommandExecutionContext,
  HouseholdCommandHandler,
} from "../../src/bootstrap/commands/householdCommand";

function context(
  payload: Readonly<Record<string, unknown>>,
): HouseholdCommandExecutionContext {
  return {
    principalUid: "uid-sensitive",
    actor: {
      principalUid: "uid-sensitive",
      householdId: "household-sensitive",
      actingMemberId: "member-sensitive",
      capabilities: ["household.read"],
    },
    envelope: {
      contractVersion: "household-command.v1",
      command: "access.record-app-visit.v1",
      commandId: "app-visit-1",
      idempotencyKey: "app-visit-1",
      householdId: "household-sensitive",
      payload,
    },
    requestedAt: "2026-07-30T00:00:00.000Z",
  };
}

function handler(dependencies: Parameters<
  typeof createMemberAccessHouseholdCommandHandlers
>[1]): HouseholdCommandHandler {
  return new Map(
    createMemberAccessHouseholdCommandHandlers(
      {} as firestore.Firestore,
      dependencies,
    ),
  ).get("access.record-app-visit.v1")!;
}

describe("member app visit startup latency", () => {
  it.each([
    ["android", "2.1.9", "2.1.9"],
    ["android", "2.1.9-private", undefined],
    ["android", { version: "2.1.9" }, undefined],
    ["ios-pwa", "2.1.9", undefined],
    ["web", "2.1.9", undefined],
  ])("[T-ADM-005] %s 접속의 버전 %j 검증과 집계를 분리한다", async (platform, androidAppVersion, accepted) => {
    const recordAccess = vi.fn().mockResolvedValue({ kind: "recorded", totalAccessCount: 1 });
    await handler({ recordAccess }).execute(context({ visitId: "app-visit-1", platform, androidAppVersion }));
    expect(recordAccess).toHaveBeenCalledExactlyOnceWith({
      householdId: "household-sensitive", memberId: "member-sensitive", visitId: "app-visit-1",
      accessedAt: "2026-07-30T00:00:00.000Z", platform, ...(accepted ? { androidAppVersion: accepted } : {}),
    });
  });

  it("[T-ADM-005][T-ANDROID-STARTUP-001] Android 상세 진단은 실제 logger까지 두 시계 그대로 한 번 전달된다", async () => {
    const logs = vi.spyOn(logger, "info").mockImplementation(() => {});
    const recordAccess = vi.fn().mockResolvedValueOnce({ kind: "recorded", totalAccessCount: 1 })
      .mockResolvedValueOnce({ kind: "already-recorded", totalAccessCount: 1 });
    const subject = handler({ recordAccess });
    const diagnostics = { version: 1, initialVisibility: "visible", visibilityTrackingStartedAtMs: 100,
      hiddenMs: 0, hiddenCount: 0, timingsMs: { authReady: 200, ledgerListenStarted: 250,
        ledgerServerSnapshotReceived: 600, firstHomeCompletePaint: 700 },
      android: { webDurationMs: 700, bridgeRoundTripMs: 15, nativeTimingsMs: { webViewReady: 90, navigationRequested: 1_000 } } };
    const payload = { visitId: "app-visit-1", platform: "android", clientStartupDurationMs: 2_000, clientStartupDiagnostics: diagnostics };
    try {
      await subject.execute(context(payload)); await subject.execute(context(payload));
      expect(logs).toHaveBeenCalledExactlyOnceWith("interactive-latency", expect.objectContaining({
        endpoint: "clientStartup", operation: "client.android-app-first-home-complete-paint.v1", stage: "total",
        elapsedMs: 2_000, clientStartupDiagnostics: diagnostics,
      }));
      expect(JSON.stringify(logs.mock.calls)).not.toMatch(/uid-sensitive|household-sensitive|member-sensitive/);
      expect(recordAccess.mock.calls[0]).toEqual([expect.not.objectContaining({ clientStartupDiagnostics: expect.anything() })]);
    } finally { logs.mockRestore(); }
  });

  it("[T-ADM-005] 실제 구조화 로그에 늦은 초기 조회까지 같은 총시간과 한 번만 기록한다", async () => {
    const logs = vi.spyOn(logger, "info").mockImplementation(() => {});
    const recordAccess = vi.fn()
      .mockResolvedValueOnce({ kind: "recorded", totalAccessCount: 1 })
      .mockResolvedValueOnce({ kind: "already-recorded", totalAccessCount: 1 });
    const subject = handler({ recordAccess });
    const diagnostics = {
      version: 1, webBuild: "build-123", initialVisibility: "visible",
      visibilityTrackingStartedAtMs: 150, hiddenMs: 600, hiddenCount: 1,
      timingsMs: {
        bootstrapStarted: 150,
        ledgerInitialReadFallback: 1_100, ledgerInitialReadCompleted: 1_500,
        categoriesInitialReadCompleted: 900, currencyPreferencesInitialReadCompleted: 910,
        authTokenObserved: 300, authTokenRequestStarted: 200, authTokenResponseEnd: 280,
        householdReadStarted: 350, householdSnapshotReceived: 1_650,
        ledgerListenStarted: 400, ledgerServerSnapshotReceived: 1_600,
        categoriesListenStarted: 410, categoriesServerSnapshotReceived: 1_610,
        currencyPreferencesListenStarted: 420, currencyPreferencesServerSnapshotReceived: 1_620,
        yearSummaryListenStarted: 440, yearSummaryFirstSnapshotReceived: 450,
        yearSummaryServerSnapshotReceived: 1_640,
        ledgerReady: 1_700, firstHomeCompletePaint: 2_000,
      },
    };
    const payload = { visitId: "app-visit-1", platform: "ios-pwa", clientStartupDurationMs: 2_000,
      clientStartupDiagnostics: diagnostics };
    try {
      await subject.execute(context(payload));
      await subject.execute(context(payload));
      expect(logs).toHaveBeenCalledExactlyOnceWith("interactive-latency", expect.objectContaining({
        endpoint: "clientStartup", operation: "client.ios-pwa-first-home-complete-paint.v1",
        stage: "total", elapsedMs: 2_000, clientStartupDiagnostics: diagnostics,
      }));
      expect(JSON.stringify(logs.mock.calls)).not.toMatch(/uid-sensitive|household-sensitive|member-sensitive/);
      expect(recordAccess.mock.calls[0]).toEqual([expect.not.objectContaining({ clientStartupDiagnostics: expect.anything() })]);
    } finally { logs.mockRestore(); }
  });

  it.each([
    ["범위 초과", { ledgerServerSnapshotReceived: 2_001 }],
    ["숫자 아님", { authTokenObserved: "private-token" }],
    ["비허용 키", { authTokenRequestStarted: 200, authTokenRequestUrl: "https://private/token?key=secret" }],
  ])("[T-ADM-005] 신규 관측 %s도 실제 logger에서는 생략하고 접속·전체 시간은 보존한다", async (_label, timingsMs) => {
    const logs = vi.spyOn(logger, "info").mockImplementation(() => {});
    const recordAccess = vi.fn(async () => ({ kind: "recorded" as const, totalAccessCount: 1 }));
    const subject = handler({ recordAccess });
    try {
      await expect(subject.execute(context({
        visitId: "app-visit-1", platform: "ios-pwa", clientStartupDurationMs: 2_000,
        clientStartupDiagnostics: {
          version: 1, initialVisibility: "visible", visibilityTrackingStartedAtMs: 150,
          hiddenMs: 0, hiddenCount: 0, timingsMs,
        },
      }))).resolves.toEqual({ kind: "recorded", totalAccessCount: 1 });
      expect(recordAccess).toHaveBeenCalledOnce();
      expect(logs).toHaveBeenCalledExactlyOnceWith("interactive-latency", expect.objectContaining({
        endpoint: "clientStartup", operation: "client.ios-pwa-first-home-complete-paint.v1",
        stage: "total", elapsedMs: 2_000,
      }));
      expect(logs.mock.calls[0][1]).not.toHaveProperty("clientStartupDiagnostics");
      expect(JSON.stringify(logs.mock.calls)).not.toMatch(/private-token|private\/token|key=secret|uid-sensitive|household-sensitive|member-sensitive/u);
    } finally { logs.mockRestore(); }
  });

  it("[T-ADM-005] 신규 관측 없는 기존 v1 진단도 실제 logger에 그대로 보존한다", async () => {
    const logs = vi.spyOn(logger, "info").mockImplementation(() => {});
    const subject = handler({ recordAccess: async () => ({ kind: "recorded", totalAccessCount: 1 }) });
    const diagnostics = {
      version: 1, initialVisibility: "visible", visibilityTrackingStartedAtMs: 150,
      hiddenMs: 0, hiddenCount: 0,
      timingsMs: { bootstrapStarted: 150, ledgerReady: 1_700, firstHomeCompletePaint: 2_000 },
    };
    try {
      await subject.execute(context({
        visitId: "app-visit-1", platform: "ios-pwa", clientStartupDurationMs: 2_000,
        clientStartupDiagnostics: diagnostics,
      }));
      expect(logs).toHaveBeenCalledExactlyOnceWith("interactive-latency", expect.objectContaining({
        elapsedMs: 2_000, clientStartupDiagnostics: diagnostics,
      }));
    } finally { logs.mockRestore(); }
  });

  it.each(["ios-pwa", "android"])("[T-ADM-005] %s 손상/대상 외 진단은 접속과 기존 총시간을 막지 않는다", async platform => {
    const recordLatency = vi.fn();
    const subject = handler({ recordAccess: async () => ({ kind: "recorded", totalAccessCount: 1 }), recordLatency });
    await expect(subject.execute(context({ visitId: "app-visit-1", platform, clientStartupDurationMs: 2_000,
      clientStartupDiagnostics: { version: 1, secret: "must-not-log" },
    }))).resolves.toMatchObject({ kind: "recorded" });
    expect(recordLatency).toHaveBeenCalledOnce();
    expect(recordLatency.mock.calls[0][0]).not.toHaveProperty("clientStartupDiagnostics");
    expect(recordLatency.mock.calls[0][0].elapsedMs).toBe(2_000);
  });

  it.each([
    [
      "android",
      "client.android-app-first-home-complete-paint.v1",
    ],
    [
      "ios-pwa",
      "client.ios-pwa-first-home-complete-paint.v1",
    ],
  ] as const)(
    "%s 첫 화면 전체 표시 시간을 PII 없는 clientStartup 표본으로 기록한다",
    async (platform, operation) => {
      const recordAccess = vi.fn(async () => ({
        kind: "recorded" as const,
        totalAccessCount: 3,
      }));
      const recordLatency = vi.fn();
      const subject = handler({ recordAccess, recordLatency });

      await expect(subject.execute(context({
        visitId: "app-visit-1",
        platform,
        clientStartupDurationMs: 3_245.6784,
      }))).resolves.toEqual({
        kind: "recorded",
        totalAccessCount: 3,
      });

      expect(recordLatency).toHaveBeenCalledWith({
        endpoint: "clientStartup",
        operation,
        elapsedMs: 3_245.678,
        status: "succeeded",
      });
      expect(JSON.stringify(recordLatency.mock.calls)).not.toMatch(
        /uid-sensitive|household-sensitive|member-sensitive/u,
      );
    },
  );

  it("구버전 payload와 재전송은 접속을 보존하면서 지연 표본을 중복 생성하지 않는다", async () => {
    const recordAccess = vi.fn()
      .mockResolvedValueOnce({
        kind: "recorded" as const,
        totalAccessCount: 1,
      })
      .mockResolvedValueOnce({
        kind: "already-recorded" as const,
        totalAccessCount: 1,
      });
    const recordLatency = vi.fn();
    const subject = handler({ recordAccess, recordLatency });

    await subject.execute(context({
      visitId: "app-visit-1",
      platform: "android",
    }));
    await subject.execute(context({
      visitId: "app-visit-1",
      platform: "android",
      clientStartupDurationMs: 2_000,
    }));

    expect(recordAccess).toHaveBeenCalledTimes(2);
    expect(recordLatency).not.toHaveBeenCalled();
  });

  it("[T-ADM-004] 롤백 전 Web의 단계 필드를 무시하고 접속과 전체 시간만 기록한다", async () => {
    const recordAccess = vi.fn(async () => ({
      kind: "recorded" as const,
      totalAccessCount: 3,
    }));
    const recordLatency = vi.fn();
    const subject = handler({ recordAccess, recordLatency });

    await expect(subject.execute(context({
      visitId: "app-visit-1",
      platform: "ios-pwa",
      clientStartupDurationMs: 2_345.6784,
      clientStartupTimingsMs: {
        navigationResponseEnd: 100,
        authReady: 450,
        sessionReady: 500,
        ledgerRequested: 550,
        ledgerReady: 2_000,
        firstHomeCompletePaint: 2_345.6784,
      },
    }))).resolves.toEqual({ kind: "recorded", totalAccessCount: 3 });

    expect(recordAccess).toHaveBeenCalledExactlyOnceWith({
      householdId: "household-sensitive",
      memberId: "member-sensitive",
      visitId: "app-visit-1",
      platform: "ios-pwa",
      accessedAt: "2026-07-30T00:00:00.000Z",
    });
    expect(recordLatency).toHaveBeenCalledExactlyOnceWith({
      endpoint: "clientStartup",
      operation: "client.ios-pwa-first-home-complete-paint.v1",
      elapsedMs: 2_345.678,
      status: "succeeded",
    });
  });

  it.each([
    ["일반 Web 표본", { platform: "web", clientStartupDurationMs: 1_000 }],
    ["음수", { platform: "android", clientStartupDurationMs: -1 }],
    ["범위 초과", { platform: "android", clientStartupDurationMs: 120_001 }],
    ["무한대", { platform: "android", clientStartupDurationMs: Infinity }],
    ["추가 필드", { platform: "android", unexpected: true }],
  ])("%s payload를 거부한다", async (_label, candidate) => {
    const recordAccess = vi.fn(async () => ({
      kind: "recorded" as const,
      totalAccessCount: 1,
    }));
    const subject = handler({ recordAccess, recordLatency: vi.fn() });

    await expect(subject.execute(context({
      visitId: "app-visit-1",
      ...candidate,
    }))).rejects.toMatchObject({ code: "INVALID_PAYLOAD" });
    expect(recordAccess).not.toHaveBeenCalled();
  });

  it("지연 로그 출력 실패가 완료된 접속 기록을 실패로 바꾸지 않는다", async () => {
    const subject = handler({
      recordAccess: async () => ({
        kind: "recorded",
        totalAccessCount: 1,
      }),
      recordLatency() {
        throw new Error("LOG_UNAVAILABLE");
      },
    });

    await expect(subject.execute(context({
      visitId: "app-visit-1",
      platform: "ios-pwa",
      clientStartupDurationMs: 2_000,
    }))).resolves.toEqual({
      kind: "recorded",
      totalAccessCount: 1,
    });
  });
});
