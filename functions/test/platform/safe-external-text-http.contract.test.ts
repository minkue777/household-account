import { describe, expect, it } from "vitest";

import { createSafeExternalTextHttpApplication } from "../../src/platform/external-operations/application/safeExternalTextHttpApplication";
import type {
  ExternalTextHttpTransportPort,
  ExternalTextHttpTransportResult,
} from "../../src/platform/external-operations/application/ports/out/externalTextHttpTransportPort";

function subject(results: readonly ExternalTextHttpTransportResult[]) {
  let cursor = 0;
  const transport: ExternalTextHttpTransportPort = {
    async execute() {
      return results[Math.min(cursor++, results.length - 1)]!;
    },
  };
  return createSafeExternalTextHttpApplication({
    policy: {
      providers: [
        {
          provider: "KIND",
          allowedHosts: ["kind.krx.co.kr"],
          allowedPorts: [443],
          maxRedirectHops: 2,
        },
      ],
      timeoutMs: 10_000,
      maxAttempts: 3,
      maxResponseBytes: 1_024,
    },
    transport,
  });
}

describe("SafeExternalTextHttp 계약", () => {
  it.each([408, 429, 503])("HTTP %s는 제한된 재시도 후 성공을 반환한다", async status => {
    await expect(subject([
      { kind: "response", status, body: "", bodyBytes: 0 },
      { kind: "response", status: 200, body: "ok", bodyBytes: 2 },
    ]).execute({ provider: "KIND", operation: "dividend-disclosure", url: "https://kind.krx.co.kr/path" }))
      .resolves.toMatchObject({ kind: "success", attempts: 2 });
  });

  it.each([401, 403])("HTTP %s 인증·권한 실패는 재시도하지 않는다", async status => {
    await expect(subject([{ kind: "response", status, body: "", bodyBytes: 0 }])
      .execute({ provider: "KIND", operation: "dividend-disclosure", url: "https://kind.krx.co.kr/path" }))
      .resolves.toMatchObject({ kind: "contract-failure", attempts: 1, httpStatus: status });
  });

  it("timeout은 제한된 횟수만 재시도하고 성공 본문을 반환한다", async () => {
    const result = await subject([
      { kind: "timeout" },
      { kind: "response", status: 200, body: "ok", bodyBytes: 2 },
    ]).execute({
      provider: "KIND",
      operation: "dividend-disclosure",
      url: "https://kind.krx.co.kr/path",
    });
    expect(result).toEqual({
      kind: "success",
      body: "ok",
      finalUrl: "https://kind.krx.co.kr/path",
      responseBytes: 2,
      attempts: 2,
    });
  });

  it.each(["https://unlisted.example/path", "https://["])("[T-EXT-003][EXT-003] 허용되지 않는 redirect %s는 다음 요청 없이 거부한다", async location => {
    const result = await subject([
      {
        kind: "response",
        status: 302,
        body: "",
        bodyBytes: 0,
        location,
      },
    ]).execute({
      provider: "KIND",
      operation: "dividend-disclosure",
      stage: "search",
      url: "https://kind.krx.co.kr/path",
    });
    expect(result).toEqual({
      kind: "security-policy-violation",
      code: "PROVIDER_HOST_NOT_ALLOWED",
      attempts: 1,
      httpStatus: 302,
      stage: "search",
    });
  });

  it("허용된 상대 redirect는 현재 위치를 기준으로 조회한다", async () => {
    await expect(subject([
      { kind: "response", status: 302, location: "../detail", body: "", bodyBytes: 0 },
      { kind: "response", status: 200, body: "ok", bodyBytes: 2 },
    ]).execute({ provider: "KIND", operation: "dividend-disclosure", url: "https://kind.krx.co.kr/search/list" }))
      .resolves.toMatchObject({ kind: "success", finalUrl: "https://kind.krx.co.kr/detail" });
  });

  it("transport가 감지한 최대 응답 크기 초과를 계약 실패로 분류한다", async () => {
    await expect(
      subject([{ kind: "response-too-large", bodyBytes: 1_025 }]).execute({
        provider: "KIND",
        operation: "dividend-disclosure",
        url: "https://kind.krx.co.kr/path",
      }),
    ).resolves.toEqual({
      kind: "contract-failure",
      code: "RESPONSE_TOO_LARGE",
      attempts: 1,
    });
  });

  it("지원하지 않는 HTTP 응답의 상태와 요청 단계를 민감한 URL 없이 보존한다", async () => {
    const result = await subject([
      { kind: "response", status: 403, body: "blocked", bodyBytes: 7 },
    ]).execute({
      provider: "KIND",
      operation: "dividend-disclosure",
      stage: "search",
      url: "https://kind.krx.co.kr/path?instrumentName=sensitive",
    });

    expect(result).toEqual({
      kind: "contract-failure",
      code: "HTTP_STATUS_NOT_SUPPORTED",
      attempts: 1,
      httpStatus: 403,
      stage: "search",
    });
    expect(result).not.toHaveProperty("url");
  });

  it("재시도 가능한 HTTP 실패에도 마지막 상태와 요청 단계를 보존한다", async () => {
    const unavailable = {
      kind: "response" as const,
      status: 503,
      body: "unavailable",
      bodyBytes: 11,
    };
    const result = await subject([unavailable, unavailable, unavailable]).execute({
      provider: "KIND",
      operation: "dividend-disclosure",
      stage: "viewer",
      url: "https://kind.krx.co.kr/path",
    });

    expect(result).toEqual({
      kind: "retryable-failure",
      code: "PROVIDER_UNAVAILABLE",
      attempts: 3,
      httpStatus: 503,
      stage: "viewer",
    });
  });

  it("HTTP 응답이 없는 실패에는 단계만 보존한다", async () => {
    const result = await subject([
      { kind: "timeout" },
      { kind: "timeout" },
      { kind: "timeout" },
    ]).execute({
      provider: "KIND",
      operation: "dividend-disclosure",
      stage: "detail",
      url: "https://kind.krx.co.kr/path",
    });

    expect(result).toEqual({
      kind: "retryable-failure",
      code: "TIMEOUT",
      attempts: 3,
      stage: "detail",
    });
    expect(result).not.toHaveProperty("httpStatus");
  });

  it("명시적으로 요청한 성공 응답에만 Set-Cookie 헤더를 전달한다", async () => {
    const response = {
      kind: "response" as const,
      status: 200,
      body: "ok",
      bodyBytes: 2,
      setCookieHeaders: ["JSESSIONID=session; Path=/; HttpOnly"],
    };

    await expect(
      subject([response]).execute({
        provider: "KIND",
        operation: "dividend-disclosure",
        url: "https://kind.krx.co.kr/path",
      }),
    ).resolves.not.toHaveProperty("setCookieHeaders");
    await expect(
      subject([response]).execute({
        provider: "KIND",
        operation: "dividend-disclosure",
        url: "https://kind.krx.co.kr/path",
        captureSetCookies: true,
      }),
    ).resolves.toMatchObject({
      kind: "success",
      setCookieHeaders: ["JSESSIONID=session; Path=/; HttpOnly"],
    });
  });
});
