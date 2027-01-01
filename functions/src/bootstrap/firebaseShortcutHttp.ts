import * as functions from "firebase-functions/v1";

import { PaymentExchangeRateReader } from "../adapters/http/paymentExchangeRateReader";
import {
  FirebaseShortcutCaptureIntakeAdapter,
  FirebaseShortcutHttpCredentialAuthorizationAdapter,
  FirebaseShortcutHttpReceiptAdapter,
  FirebaseShortcutIngressGateAdapter,
  Sha256ShortcutHttpHashAdapter,
} from "../adapters/firebase/payment-capture/firebaseShortcutHttpInfrastructure";
import { HmacShortcutCredentialSecretAdapter } from "../adapters/firebase/payment-capture/firebaseShortcutCredentialInfrastructure";
import { FirebaseShortcutMessageDiagnosticAdapter } from "../adapters/firebase/payment-capture/firebaseShortcutMessageDiagnostic";
import { usesDeviceKey } from "../adapters/firebase/privacy/deviceOnly";
import { runAsCaptureSender } from "../adapters/firebase/payment-capture/deviceCapture";
import { CaptureMembershipLost } from "../contexts/payment-capture/android-payment-ingestion/application/ports/in/captureAuthorizationInputPort";
import {
  createShortcutHttpRequestProcessorApplication,
  SHORTCUT_HTTP_TIMEOUT_SECONDS,
} from "../contexts/payment-capture/shortcut-ingestion/application/shortcutHttpRequestProcessorApplication";
import {
  createShortcutCardMessageParser,
  createShortcutValueNormalizer,
} from "../contexts/payment-capture/shortcut-ingestion/public";
import {
  createShortcutHttpInboundHandler,
  type ShortcutHttpInboundRequest,
} from "../contexts/payment-capture/shortcut-ingestion/adapters/in/http/shortcutHttpInboundHandler";
import {
  setCurrentInteractiveLatencyOperation,
  startInteractiveLatencyInvocation,
  type InteractiveLatencyStatus,
} from "../observability/interactiveLatency";
import { db, REGION } from "../config";
import { createFirebaseCaptureSubmissionPort } from "./firebaseCaptureSubmission";
import { createFirebaseShortcutCredentialLifecycle } from "./commands/shortcutCredentialHouseholdCommandHandlers";

function configuredPositiveInteger(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid positive integer configuration: ${name}`);
  }
  return parsed;
}

function allowedOrigins(): ReadonlySet<string> {
  return new Set(
    (process.env.SHORTCUT_CORS_ORIGINS ?? "")
      .split(",")
      .map((origin) => origin.trim())
      .filter((origin) => /^https:\/\//u.test(origin) && origin !== "*"),
  );
}

const lifecycle = createFirebaseShortcutCredentialLifecycle(db);
const gate = new FirebaseShortcutIngressGateAdapter(db, {
  maxIpRequestsPerMinute: configuredPositiveInteger(
    "SHORTCUT_IP_REQUESTS_PER_MINUTE",
    60,
  ),
  maxCredentialRequestsPerMinute: configuredPositiveInteger(
    "SHORTCUT_CREDENTIAL_REQUESTS_PER_MINUTE",
    30,
  ),
  maxCredentialRequestsPerDay: configuredPositiveInteger(
    "SHORTCUT_CREDENTIAL_REQUESTS_PER_DAY",
    500,
  ),
});
const deviceReceipts = new FirebaseShortcutHttpReceiptAdapter(db, "device");
const inbound = createShortcutHttpInboundHandler({
  limits: {
    maxBodyBytes: configuredPositiveInteger("SHORTCUT_MAX_BODY_BYTES", 16_384),
    maxMessageChars: configuredPositiveInteger(
      "SHORTCUT_MAX_MESSAGE_CHARS",
      4_096,
    ),
    maxIdempotencyKeyChars: configuredPositiveInteger(
      "SHORTCUT_MAX_IDEMPOTENCY_KEY_CHARS",
      160,
    ),
  },
  normalizer: createShortcutValueNormalizer(),
  ingressGate: gate,
  processor: createShortcutHttpRequestProcessorApplication({
    credentials: new FirebaseShortcutHttpCredentialAuthorizationAdapter(
      lifecycle,
    ),
    credentialGate: gate,
    parser: createShortcutCardMessageParser(),
    intake: new FirebaseShortcutCaptureIntakeAdapter(
      createFirebaseCaptureSubmissionPort(),
      new PaymentExchangeRateReader(),
    ),
    receipts: new FirebaseShortcutHttpReceiptAdapter(db),
    async runAuthorized({ actor, credentialId }, process) {
      const { principalUid, householdId, actingMemberId, capabilities } = actor;
      try {
        return await runAsCaptureSender(db, { principalId: principalUid, householdId, actingMemberId, capabilities },
          () => process(usesDeviceKey(householdId) ? deviceReceipts : undefined), credentialId);
      } catch (error) {
        if (error instanceof CaptureMembershipLost) return { kind: "error", code: "HOUSEHOLD_FORBIDDEN", retryable: false };
        throw error;
      }
    },
    hashes: new Sha256ShortcutHttpHashAdapter(),
    messageDiagnostics: new FirebaseShortcutMessageDiagnosticAdapter(db),
  }),
});

function requestMethod(method: string): ShortcutHttpInboundRequest["method"] {
  return method === "POST" ||
    method === "OPTIONS" ||
    method === "PUT" ||
    method === "DELETE"
    ? method
    : "GET";
}

function rawBodyBytes(request: functions.https.Request): number {
  const rawBody = request.rawBody;
  if (Buffer.isBuffer(rawBody)) return rawBody.byteLength;
  try {
    return Buffer.byteLength(JSON.stringify(request.body ?? null), "utf8");
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

function authorizationShape(
  authorization: string | undefined,
): "missing" | "malformed" | "credential-format-valid" {
  if (authorization === undefined) return "missing";
  const match = authorization.match(/^Bearer\s+([^\s]+)$/u);
  if (
    match?.[1] === undefined ||
    HmacShortcutCredentialSecretAdapter.credentialId(match[1]) === undefined
  ) {
    return "malformed";
  }
  return "credential-format-valid";
}

function setCorsHeaders(
  response: { set(field: string, value?: string): unknown },
  origin: string,
): void {
  response.set("Access-Control-Allow-Origin", origin);
  response.set("Vary", "Origin");
  response.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  response.set(
    "Access-Control-Allow-Headers",
    "Authorization, Content-Type, Idempotency-Key",
  );
  response.set("Access-Control-Max-Age", "600");
}

function shortcutLatencyStatus(status: number): InteractiveLatencyStatus {
  if (status >= 500) return "failed";
  if (status >= 400) return "rejected";
  return "succeeded";
}

export const addExpenseFromMessage = functions
  .region(REGION)
  .runWith({
    secrets: ["SHORTCUT_CREDENTIAL_PEPPER"],
    timeoutSeconds: SHORTCUT_HTTP_TIMEOUT_SECONDS,
    memory: "256MB",
  })
  .https.onRequest(async (request, response) => {
    const receivedAt = new Date().toISOString();
    const latency = startInteractiveLatencyInvocation("addExpenseFromMessage");
    return latency.run(async () => {
      setCurrentInteractiveLatencyOperation(
        "payment-capture.submit-ios-shortcut-message.v1",
      );
      try {
        response.set("Cache-Control", "no-store");
        response.set("X-Content-Type-Options", "nosniff");

        const origin = request.get("origin")?.trim();
        if (origin !== undefined) {
          if (!allowedOrigins().has(origin)) {
            latency.complete("rejected");
            response.status(403).json({
              contractVersion: "shortcut-payment-response.v1",
              error: { code: "ORIGIN_NOT_ALLOWED", retryable: false },
            });
            return;
          }
          setCorsHeaders(response, origin);
        }

        const authorization = request.get("authorization");
        // 단축어 설정 요청은 결제 파서, 원문 진단, 결제 영수증을 거치지 않습니다.
        if (request.body?.contractVersion === "shortcut-connection.v1") {
          const code = authorization?.match(/^Bearer (hca-link\.v1\.[A-Za-z0-9_-]{43})$/u)?.[1];
          if (request.method !== "POST" || origin !== undefined || !request.is("application/json") ||
              rawBodyBytes(request) > 512 || Object.keys(request.body).length !== 1 || !code) {
            latency.complete("rejected");
            response.status(400).end();
            return;
          }
          const limit = await gate.evaluateIp(request.ip || request.socket.remoteAddress || "unknown-remote-address");
          if (limit.kind !== "allowed") {
            latency.complete("rejected");
            response.status(429).end();
            return;
          }
          const result = await lifecycle.exchangeConnection({ code, requestedAt: receivedAt });
          if (result.kind !== "connected") {
            const status = result.kind === "invalid" ? 401 : 503;
            latency.complete(shortcutLatencyStatus(status));
            response.status(status).end();
            return;
          }
          latency.complete("succeeded");
          response.status(200).type("text/plain").send(result.rawCredential);
          return;
        }
        const contentType = request.get("content-type");
        const idempotencyKey = request.get("idempotency-key");
        functions.logger.info("shortcut_http_authorization", {
          shape: authorizationShape(authorization),
        });
        let result: Awaited<ReturnType<typeof inbound.handle>>;
        try {
          result = await inbound.handle({
            method: requestMethod(request.method),
            headers: {
              ...(authorization === undefined ? {} : { authorization }),
              ...(contentType === undefined ? {} : { contentType }),
              ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
              ...(origin === undefined ? {} : { origin }),
            },
            rawBodyBytes: rawBodyBytes(request),
            body: request.body,
            receivedAt,
            remoteAddress:
              request.ip ||
              request.socket.remoteAddress ||
              "unknown-remote-address",
          });
        } catch {
          latency.complete("failed");
          response.status(503).json({
            contractVersion: "shortcut-payment-response.v1",
            error: {
              code: "PAYMENT_INTAKE_TEMPORARILY_UNAVAILABLE",
              retryable: true,
            },
          });
          return;
        }
        functions.logger.info("shortcut_http_result", {
          status: result.status,
          ...(result.body !== null && "error" in result.body
            ? { errorCode: result.body.error.code }
            : {}),
        });
        latency.complete(shortcutLatencyStatus(result.status));
        if (result.status === 204) {
          response.status(204).send("");
          return;
        }
        response.status(result.status).json(result.body);
      } catch (error) {
        latency.complete("failed");
        throw error;
      }
    });
  });
