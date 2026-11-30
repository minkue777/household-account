import { describe, expect, it, vi } from "vitest";

import {
  GoogleCloudInteractiveLatencyReader,
  summarizeInteractiveLatency,
  type InteractiveLatencyObservation,
} from "../../src/adapters/google-cloud/admin/googleCloudInteractiveLatencyReader";

describe("Google Cloud interactive latency reader", () => {
  it("헤더 수신 후 본문이 지연되어도 페이지 제한 시간에 중단한다", async () => {
    vi.useFakeTimers();
    try {
      const reader = new GoogleCloudInteractiveLatencyReader("test-project", {
        async getAccessToken() { return { access_token: "test-token" }; },
      }, async (_url, { signal }) => ({
        ok: true, status: 200,
        json: () => new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
      }), 4_000);
      const rejected = expect(reader.read({ generatedAt: "2026-12-01T00:00:00Z", windowHours: 24 }))
        .rejects.toMatchObject({ name: "AbortError" });
      await vi.advanceTimersByTimeAsync(4_000);
      await rejected;
    } finally {
      vi.useRealTimers();
    }
  });
  it.each([
    { initialVisibility: "visible", hiddenMs: 4_131, hiddenCount: 1 },
    { initialVisibility: "hidden", hiddenMs: 0, hiddenCount: 0 },
    { initialVisibility: "visible", hiddenMs: 0, hiddenCount: 1 },
  ])("[T-ADM-005] 백그라운드가 섞인 iPhone 시작은 통계에서 제외한다: $initialVisibility/$hiddenMs/$hiddenCount", async background => {
    const entries = [3_030, 3_142, 3_294, 2_543, 16_774].map((elapsedMs, index) => ({
      timestamp: `2026-10-15T15:48:0${index}.000Z`,
      jsonPayload: {
        endpoint: "clientStartup",
        operation: "client.ios-pwa-first-home-complete-paint.v1",
        status: "succeeded", elapsedMs,
        clientStartupDiagnostics: {
          version: 1, visibilityTrackingStartedAtMs: 0, timingsMs: {},
          ...(index === 4 ? background : { initialVisibility: "visible", hiddenMs: 0, hiddenCount: 0 }),
        },
      },
    }));
    const reader = new GoogleCloudInteractiveLatencyReader("test-project", {
      async getAccessToken() { return { access_token: "test-token" }; },
    }, async () => ({ ok: true, status: 200, async json() { return { entries }; } }));

    const result = await reader.read({ generatedAt: "2026-10-16T00:00:00Z", windowHours: 24 });
    expect(result.operations).toEqual([expect.objectContaining({
      sampleCount: 4, succeededCount: 4, rejectedCount: 0, failedCount: 0,
      averageMs: 3_002.3, p95Ms: 3_294, maxMs: 3_294,
      latestAt: "2026-10-15T15:48:03.000Z",
    })]);
  });

  it("[T-ADM-005] 느린 전경 실행과 진단 없는 구버전·손상 진단·Android 표본은 임의로 제거하지 않는다", async () => {
    const ios = {
      endpoint: "clientStartup", operation: "client.ios-pwa-first-home-complete-paint.v1",
      status: "succeeded", elapsedMs: 9_995,
    };
    const diagnostics = {
      version: 1, initialVisibility: "visible", hiddenMs: 0, hiddenCount: 0,
      visibilityTrackingStartedAtMs: 0, timingsMs: {},
    };
    const payloads = [
      { ...ios, clientStartupDiagnostics: diagnostics },
      ios,
      { ...ios, clientStartupDiagnostics: { ...diagnostics, hiddenMs: -1 } },
      { ...ios, operation: "client.android-app-first-home-complete-paint.v1", clientStartupDiagnostics: {
        ...diagnostics, hiddenMs: 1_000, hiddenCount: 1,
        android: { webDurationMs: 9_000, bridgeRoundTripMs: 1 },
      } },
    ];
    const reader = new GoogleCloudInteractiveLatencyReader("test-project", {
      async getAccessToken() { return { access_token: "test-token" }; },
    }, async () => ({ ok: true, status: 200, async json() {
      return { entries: payloads.map(jsonPayload => ({ timestamp: "2026-10-15T15:48:00Z", jsonPayload })) };
    } }));

    const result = await reader.read({ generatedAt: "2026-10-16T00:00:00Z", windowHours: 24 });
    expect(result.operations).toEqual([
      expect.objectContaining({ operation: ios.operation, sampleCount: 3, averageMs: 9_995, maxMs: 9_995 }),
      expect.objectContaining({ operation: "client.android-app-first-home-complete-paint.v1", sampleCount: 1, averageMs: 9_995 }),
    ]);
  });

  it("[T-ADM-005] 전부 백그라운드 표본이면 0초 정상 실행 행을 만들지 않는다", async () => {
    const reader = new GoogleCloudInteractiveLatencyReader("test-project", {
      async getAccessToken() { return { access_token: "test-token" }; },
    }, async () => ({ ok: true, status: 200, async json() { return { entries: [{
      timestamp: "2026-10-15T15:48:00Z",
      jsonPayload: { endpoint: "clientStartup", operation: "client.ios-pwa-first-home-complete-paint.v1",
        status: "succeeded", elapsedMs: 1_000, clientStartupDiagnostics: {
          version: 1, initialVisibility: "hidden", hiddenMs: 500, hiddenCount: 1,
          visibilityTrackingStartedAtMs: 0, timingsMs: {},
        } },
    }] }; } }));
    expect((await reader.read({ generatedAt: "2026-10-16T00:00:00Z", windowHours: 24 })).operations).toEqual([]);
  });

  it.each([
    { statuses: ["rejected"], succeeded: 0, rejected: 1, failed: 0 },
    { statuses: ["succeeded", "rejected", "failed"], succeeded: 1, rejected: 1, failed: 1 },
  ])("[T-ADM-004] iPhone 정책 거절은 실패와 분리한다: $statuses", async ({ statuses, succeeded, rejected, failed }) => {
    const reader = new GoogleCloudInteractiveLatencyReader("test-project", {
      async getAccessToken() { return { access_token: "test-token" }; },
    }, async () => ({ ok: true, status: 200, async json() {
      return { entries: statuses.map((status, index) => ({
        timestamp: `2026-09-18T06:24:4${index}.000Z`,
        jsonPayload: {
          endpoint: "addExpenseFromMessage",
          operation: "payment-capture.submit-ios-shortcut-message.v1",
          elapsedMs: 100,
          status,
        },
      })) };
    } }));
    const result = await reader.read({ generatedAt: "2026-09-18T07:00:00Z", windowHours: 24 });
    expect(result.operations).toEqual([expect.objectContaining({
      sampleCount: statuses.length,
      succeededCount: succeeded,
      rejectedCount: rejected,
      failedCount: failed,
      averageMs: 100,
    })]);
  });

  it("[T-ADM-004] 재시도의 최종 거절은 실패로 남기지 않고 다른 실제 실패는 보존한다", () => {
    const base = {
      endpoint: "addExpenseFromMessage" as const,
      operation: "payment-capture.submit-ios-shortcut-message.v1",
      elapsedMs: 100,
    };
    expect(summarizeInteractiveLatency([
      { ...base, correlationId: "retried", status: "failed", timestamp: "2026-09-18T06:24:40Z" },
      { ...base, correlationId: "retried", status: "rejected", timestamp: "2026-09-18T06:24:41Z" },
      { ...base, correlationId: "server-error", status: "failed", timestamp: "2026-09-18T06:24:42Z" },
    ])).toEqual([expect.objectContaining({ sampleCount: 2, succeededCount: 0, rejectedCount: 1, failedCount: 1 })]);
  });

  it('조회 제한 뒤 다음 페이지가 있으면 전체 기간의 available 통계로 표시하지 않는다', async () => {
    let calls = 0;
    const reader = new GoogleCloudInteractiveLatencyReader('test-project', {
      async getAccessToken() { return { access_token: 'test-token' }; },
    }, async () => {
      calls += 1;
      return { ok: true, status: 200, async json() {
        return { entries: [{ timestamp: '2026-09-06T00:00:00Z', jsonPayload: {
          endpoint: 'executeHouseholdCommand', operation: 'ledger.update-transaction.v1', elapsedMs: 100, status: 'succeeded',
        } }], nextPageToken: `page-${calls}` };
      } };
    });
    const result = await reader.read({ generatedAt: '2026-09-06T01:00:00Z', windowHours: 24 });
    expect(result.status).toBe('partial');
    expect(calls).toBe(4);
    expect(result.operations[0].sampleCount).toBe(4);
  });
  it("aggregates Cloud Function totals by endpoint and operation", () => {
    const observations: InteractiveLatencyObservation[] = [
      {
        endpoint: "executeHouseholdCommand",
        operation: "ledger.transaction.update.v1",
        elapsedMs: 100,
        status: "succeeded",
        timestamp: "2026-07-28T00:00:00.000Z",
      },
      {
        endpoint: "executeHouseholdCommand",
        operation: "ledger.transaction.update.v1",
        elapsedMs: 200,
        status: "succeeded",
        timestamp: "2026-07-28T00:01:00.000Z",
      },
      {
        endpoint: "executeHouseholdCommand",
        operation: "ledger.transaction.update.v1",
        elapsedMs: 400,
        status: "failed",
        timestamp: "2026-07-28T00:02:00.000Z",
      },
      {
        endpoint: "executeHouseholdQuery",
        operation: "portfolio.market-data.search.v1",
        elapsedMs: 50,
        status: "succeeded",
        timestamp: "2026-07-28T00:03:00.000Z",
      },
      {
        endpoint: "addExpenseFromMessage",
        operation: "payment-capture.submit-ios-shortcut-message.v1",
        elapsedMs: 75,
        status: "succeeded",
        timestamp: "2026-07-28T00:04:00.000Z",
      },
    ];

    expect(summarizeInteractiveLatency(observations)).toEqual([
      {
        endpoint: "executeHouseholdCommand",
        operation: "ledger.transaction.update.v1",
        sampleCount: 3,
        succeededCount: 2,
        rejectedCount: 0,

        failedCount: 1,
        averageMs: 233.3,
        p95Ms: 400,
        maxMs: 400,
        latestAt: "2026-07-28T00:02:00.000Z",
      },
      {
        endpoint: "addExpenseFromMessage",
        operation: "payment-capture.submit-ios-shortcut-message.v1",
        sampleCount: 1,
        succeededCount: 1,
        rejectedCount: 0,

        failedCount: 0,
        averageMs: 75,
        p95Ms: 75,
        maxMs: 75,
        latestAt: "2026-07-28T00:04:00.000Z",
      },
      {
        endpoint: "executeHouseholdQuery",
        operation: "portfolio.market-data.search.v1",
        sampleCount: 1,
        succeededCount: 1,
        rejectedCount: 0,

        failedCount: 0,
        averageMs: 50,
        p95Ms: 50,
        maxMs: 50,
        latestAt: "2026-07-28T00:03:00.000Z",
      },
    ]);
  });

  it("과거 사건별 날짜 cutoff 없이 요청 범위의 표본을 그대로 집계한다", () => {
    for (const operation of ["ledger.split-transaction.v1", "ledger.split-existing-transaction-monthly.v1", "ledger.cancel-monthly-split.v1", "portfolio.refresh-market-values.v1", "notifications.deliver-ios-shortcut.v1"]) {
      const rows: InteractiveLatencyObservation[] = [
        { endpoint: "executeHouseholdCommand", operation, elapsedMs: 20_000, status: "succeeded", timestamp: "2026-07-28T00:00:00Z" },
        { endpoint: "executeHouseholdCommand", operation, elapsedMs: 300, status: "succeeded", timestamp: "2026-10-05T00:00:00Z" },
      ];
      expect(summarizeInteractiveLatency(rows)).toEqual([expect.objectContaining({ sampleCount: 2, succeededCount: 2, maxMs: 20_000, averageMs: 10_150 })]);
    }
  });

  it("사용자 체감과 무관한 요청 저장·관리자 보조 조회를 제외하고 실제 FCM 접수 시간을 집계한다", () => {
    const summary = summarizeInteractiveLatency([
      {
        endpoint: "executeHouseholdCommand",
        operation: "ledger.request-notification.v1",
        elapsedMs: 90,
        status: "succeeded",
        timestamp: "2026-07-29T12:00:00.000Z",
      },
      {
        endpoint: "executeHouseholdQuery",
        operation: "access.list-asset-owner-profiles.v1",
        elapsedMs: 140,
        status: "succeeded",
        timestamp: "2026-07-29T12:00:00.500Z",
      },
      {
        endpoint: "consumeNotificationOutbox",
        operation: "notifications.deliver-household-request.v1",
        elapsedMs: 1_250,
        status: "succeeded",
        timestamp: "2026-07-29T12:00:01.000Z",
      },
    ]);

    expect(summary).toEqual([
      {
        endpoint: "consumeNotificationOutbox",
        operation: "notifications.deliver-household-request.v1",
        sampleCount: 1,
        succeededCount: 1,
        rejectedCount: 0,

        failedCount: 0,
        averageMs: 1_250,
        p95Ms: 1_250,
        maxMs: 1_250,
        latestAt: "2026-07-29T12:00:01.000Z",
      },
    ]);
  });

  it("알림 재시도는 correlation별 최종 결과만 세고 실제 provider 성공 시간만 지연값에 반영한다", () => {
    const operation = "notifications.deliver-ios-shortcut.v1";
    const summary = summarizeInteractiveLatency([
      {
        correlationId: "event-a",
        endpoint: "consumeNotificationOutbox",
        operation,
        elapsedMs: 20_000,
        status: "failed",
        timestamp: "2026-08-02T14:00:00.000Z",
      },
      {
        correlationId: "event-a",
        endpoint: "consumeNotificationOutbox",
        operation,
        elapsedMs: 8_000,
        status: "failed",
        timestamp: "2026-08-02T14:01:00.000Z",
      },
      {
        correlationId: "event-a",
        endpoint: "consumeNotificationOutbox",
        operation,
        elapsedMs: 1_250,
        status: "succeeded",
        timestamp: "2026-08-02T14:02:00.000Z",
      },
      {
        correlationId: "event-b",
        endpoint: "consumeNotificationOutbox",
        operation,
        elapsedMs: 900,
        status: "failed",
        timestamp: "2026-08-02T14:03:00.000Z",
      },
      {
        correlationId: "event-without-target",
        endpoint: "consumeNotificationOutbox",
        operation,
        elapsedMs: 100,
        status: "rejected",
        timestamp: "2026-08-02T14:04:00.000Z",
      },
    ]);

    expect(summary).toEqual([
      {
        endpoint: "consumeNotificationOutbox",
        operation,
        sampleCount: 2,
        succeededCount: 1,
        rejectedCount: 0,

        failedCount: 1,
        averageMs: 1_250,
        p95Ms: 1_250,
        maxMs: 1_250,
        latestAt: "2026-08-02T14:03:00.000Z",
      },
    ]);
  });

  it("알림 provider 성공 표본이 없으면 실패 건수는 보존하고 지연값은 0으로 표시한다", () => {
    const summary = summarizeInteractiveLatency([
      {
        correlationId: "failed-event",
        endpoint: "consumeNotificationOutbox",
        operation: "notifications.deliver-household-request.v1",
        elapsedMs: 3_500,
        status: "failed",
        timestamp: "2026-08-02T10:00:00.000Z",
      },
    ]);

    expect(summary).toEqual([
      {
        endpoint: "consumeNotificationOutbox",
        operation: "notifications.deliver-household-request.v1",
        sampleCount: 1,
        succeededCount: 0,
        rejectedCount: 0,

        failedCount: 1,
        averageMs: 0,
        p95Ms: 0,
        maxMs: 0,
        latestAt: "2026-08-02T10:00:00.000Z",
      },
    ]);
  });

  it("알림 대상 없음으로 거부된 요청은 provider 호출 지표에서 제외한다", () => {
    expect(summarizeInteractiveLatency([
      {
        correlationId: "event-without-target",
        endpoint: "consumeNotificationOutbox",
        operation: "notifications.deliver-household-request.v1",
        elapsedMs: 100,
        status: "rejected",
        timestamp: "2026-08-02T10:00:00.000Z",
      },
    ])).toEqual([]);
  });

  it("같은 correlation을 공유해도 서로 다른 endpoint와 operation은 각각 보존한다", () => {
    const summary = summarizeInteractiveLatency([
      {
        correlationId: "shared-correlation",
        endpoint: "executeHouseholdCommand",
        operation: "ledger.update-transaction.v1",
        elapsedMs: 120,
        status: "succeeded",
        timestamp: "2026-08-02T10:00:00.000Z",
      },
      {
        correlationId: "shared-correlation",
        endpoint: "consumeNotificationOutbox",
        operation: "notifications.deliver-household-request.v1",
        elapsedMs: 450,
        status: "succeeded",
        timestamp: "2026-08-02T10:00:01.000Z",
      },
    ]);

    expect(summary).toHaveLength(2);
    expect(summary.map(({ endpoint, operation }) => ({ endpoint, operation })))
      .toEqual(expect.arrayContaining([
        {
          endpoint: "executeHouseholdCommand",
          operation: "ledger.update-transaction.v1",
        },
        {
          endpoint: "consumeNotificationOutbox",
          operation: "notifications.deliver-household-request.v1",
        },
      ]));
  });

  it("Cloud Logging correlationId를 읽어 같은 Outbox event의 재시도를 한 건으로 축약한다", async () => {
    const reader = new GoogleCloudInteractiveLatencyReader(
      "project-a",
      {
        getAccessToken: async () => ({ access_token: "token-a" }),
      },
      async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          entries: [
            {
              timestamp: "2026-08-02T14:01:00.000Z",
              jsonPayload: {
                correlationId: "same-outbox-event",
                endpoint: "consumeNotificationOutbox",
                operation: "notifications.deliver-ios-shortcut.v1",
                elapsedMs: 700,
                status: "succeeded",
              },
            },
            {
              timestamp: "2026-08-02T14:00:00.000Z",
              jsonPayload: {
                correlationId: "same-outbox-event",
                endpoint: "consumeNotificationOutbox",
                operation: "notifications.deliver-ios-shortcut.v1",
                elapsedMs: 10_000,
                status: "failed",
              },
            },
          ],
        }),
      }),
    );

    const result = await reader.read({
      generatedAt: "2026-08-02T15:00:00.000Z",
      windowHours: 24,
    });

    expect(result.operations).toEqual([
      {
        endpoint: "consumeNotificationOutbox",
        operation: "notifications.deliver-ios-shortcut.v1",
        sampleCount: 1,
        succeededCount: 1,
        rejectedCount: 0,

        failedCount: 0,
        averageMs: 700,
        p95Ms: 700,
        maxMs: 700,
        latestAt: "2026-08-02T14:01:00.000Z",
      },
    ]);
  });

  it("Android·iPhone 첫 화면과 긴 Outbox 대기를 허용 endpoint로 읽는다", async () => {
    const reader = new GoogleCloudInteractiveLatencyReader(
      "project-a",
      {
        getAccessToken: async () => ({ access_token: "token-a" }),
      },
      async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          entries: [
            {
              timestamp: "2026-08-02T14:00:00.000Z",
              jsonPayload: {
                endpoint: "clientStartup",
                operation: "client.android-app-first-home-complete-paint.v1",
                elapsedMs: 3_450,
                status: "succeeded",
              },
            },
            {
              timestamp: "2026-08-02T14:00:00.500Z",
              jsonPayload: {
                endpoint: "clientStartup",
                operation: "client.ios-pwa-first-home-complete-paint.v1",
                elapsedMs: 2_850,
                status: "succeeded",
              },
            },
            {
              timestamp: "2026-08-02T14:00:00.750Z",
              jsonPayload: {
                endpoint: "createWebViewSessionToken",
                operation: "access.create-webview-session-token.v1",
                elapsedMs: 450,
                status: "succeeded",
              },
            },
            {
              timestamp: "2026-08-02T14:00:01.000Z",
              jsonPayload: {
                endpoint: "consumeNotificationOutbox",
                operation: "notifications.deliver-ios-shortcut.v1",
                elapsedMs: 15 * 60 * 1_000,
                status: "succeeded",
              },
            },
          ],
        }),
      }),
    );

    const result = await reader.read({
      generatedAt: "2026-08-02T15:00:00.000Z",
      windowHours: 24,
    });

    expect(result.operations.map(({ endpoint, operation }) => ({
      endpoint,
      operation,
    }))).toEqual([
      {
        endpoint: "consumeNotificationOutbox",
        operation: "notifications.deliver-ios-shortcut.v1",
      },
      {
        endpoint: "clientStartup",
        operation: "client.android-app-first-home-complete-paint.v1",
      },
      {
        endpoint: "clientStartup",
        operation: "client.ios-pwa-first-home-complete-paint.v1",
      },
    ]);
  });
});
