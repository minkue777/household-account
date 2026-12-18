import { v1ReceiptSuffix } from "../../android-payment-ingestion/public";
import type { ShortcutHttpRequestProcessorInputPort } from "./ports/in/shortcutHttpRequestProcessorInputPort";
import type {
  ShortcutHttpCredentialAuthorizationPort,
  ShortcutHttpCredentialGatePort,
  ShortcutHttpHashPort,
  ShortcutHttpMessageParserPort,
  ShortcutHttpPaymentIntakePort,
  ShortcutHttpReceiptPort,
  ShortcutMessageDiagnosticPort,
} from "./ports/out/shortcutHttpInboundPorts";
import type { ShortcutHttpAuthorizedCredential, ShortcutHttpRequestProcessingResult } from "../domain/model/shortcutHttpInbound";
import { containsSensitiveNotificationContent, isKbPayUsageNotification } from "../../android-payment-ingestion/public";
import { isShortcutNotification } from "../domain/policies/shortcutNotification";
import type { CardNotificationStatus } from "../domain/model/shortcutCredentialLifecycle";

export const SHORTCUT_HTTP_TIMEOUT_SECONDS = 30;
const DIAGNOSTIC_WAIT_MS = 500;
const RESPONSE_RESERVE_MS = 1_000;

export interface ShortcutHttpRequestProcessorDependencies {
  readonly credentials: ShortcutHttpCredentialAuthorizationPort;
  readonly credentialGate: ShortcutHttpCredentialGatePort;
  readonly parser: ShortcutHttpMessageParserPort;
  readonly intake: ShortcutHttpPaymentIntakePort;
  readonly receipts: ShortcutHttpReceiptPort;
  readonly runAuthorized?: (
    credential: ShortcutHttpAuthorizedCredential,
    process: (receipts?: ShortcutHttpReceiptPort) => Promise<ShortcutHttpRequestProcessingResult>,
  ) => Promise<ShortcutHttpRequestProcessingResult>;
  readonly hashes: ShortcutHttpHashPort;
  readonly messageDiagnostics?: ShortcutMessageDiagnosticPort;
}

function processingError(
  code: Extract<ShortcutHttpRequestProcessingResult, { kind: "error" }>["code"],
  retryable = false,
): ShortcutHttpRequestProcessingResult {
  return { kind: "error", code, retryable };
}

function notificationStatus(result: ShortcutHttpRequestProcessingResult): CardNotificationStatus {
  if (result.kind === "device-saved") return "recorded";
  if (result.kind === "error") {
    if (result.code === "CARD_NOT_REGISTERED_FOR_ACTOR") return "unregistered";
    return result.retryable ? "review" : "unsupported";
  }
  if (result.kind === "success" && ["created", "duplicate", "cancelled"].includes(result.transaction.kind)) {
    return "recorded";
  }
  return "review";
}

export function createShortcutHttpRequestProcessorApplication(
  dependencies: ShortcutHttpRequestProcessorDependencies,
): ShortcutHttpRequestProcessorInputPort {
  return {
    async process(input) {
      const authorization = await dependencies.credentials.authorize({
        bearerCredential: input.bearerCredential,
        requestedAt: input.requestedAt,
      });
      if (authorization.kind === "unauthenticated") {
        return processingError(authorization.code);
      }
      if (authorization.kind === "forbidden") {
        return processingError("HOUSEHOLD_FORBIDDEN");
      }

      const gate = await dependencies.credentialGate.evaluate(
        authorization.credential.credentialId,
      );
      if (gate.kind === "rate-limited") {
        return processingError("RATE_LIMITED", true);
      }
      if (gate.kind === "quota-exceeded") {
        return processingError("QUOTA_EXCEEDED", true);
      }

      // 기존 단축어의 텍스트 입력으로 인증과 서버 접근만 확인한다.
      if (input.normalizedMessage === "[가계부 연결 확인]") {
        return { kind: "connection-checked" };
      }
      const { credential } = authorization;
      const processPayment = (receipts = dependencies.receipts) =>
        processAuthorizedPayment(dependencies, input, credential, receipts);
      return dependencies.runAuthorized ? dependencies.runAuthorized(credential, processPayment) : processPayment();
    },
  };
}

async function processAuthorizedPayment(
  dependencies: ShortcutHttpRequestProcessorDependencies,
  input: Parameters<ShortcutHttpRequestProcessorInputPort["process"]>[0],
  credential: ShortcutHttpAuthorizedCredential,
  receipts: ShortcutHttpReceiptPort,
): Promise<ShortcutHttpRequestProcessingResult> {
  const cardNotification = isShortcutNotification(input.normalizedMessage);
  const payloadHash = dependencies.hashes.hash(input.normalizedMessage);
  const retainRejection = async (
    parserRejectionCode: Parameters<ShortcutMessageDiagnosticPort["retain"]>[0]["parserRejectionCode"],
  ): Promise<void> => {
    if (!dependencies.messageDiagnostics) return;
    const deadline = Date.parse(input.requestedAt) + SHORTCUT_HTTP_TIMEOUT_SECONDS * 1_000 - RESPONSE_RESERVE_MS;
    const remaining = Math.max(0, Math.min(DIAGNOSTIC_WAIT_MS, deadline - Date.now()));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (containsSensitiveNotificationContent(input.diagnosticRawMessage) ||
          containsSensitiveNotificationContent(input.normalizedMessage) ||
          isKbPayUsageNotification(input.normalizedMessage)) return;
      const write = dependencies.messageDiagnostics.retain({
        actor: credential.actor,
        credentialIdHash: dependencies.hashes.hash(
          credential.credentialId,
        ),
        payloadHash,
        rawMessage: input.diagnosticRawMessage,
        normalizedMessage: input.normalizedMessage,
        parserRejectionCode,
        requestedAt: input.requestedAt,
      });
      await Promise.race([
        write,
        new Promise<void>(resolve => { timer = setTimeout(resolve, remaining); }),
      ]);
    } catch {
      // 임시 진단 저장 실패가 결제 요청의 업무 결과를 바꾸면 안 됩니다.
    } finally {
      clearTimeout(timer);
    }
  };
  const logicalKey =
    input.idempotencyKey === undefined || input.idempotencyKey === ""
      ? `derived:${payloadHash}`
      : `provided:${input.idempotencyKey}`;
  const receiptKey = `${credential.credentialId}:${logicalKey}`;
  const commandId = `shortcut-command-${dependencies.hashes
    .hash(receiptKey)
    .slice(0, 24)}`;
  const claim = await receipts.claim({ receiptKey, payloadHash, receivedAt: input.requestedAt, householdId: credential.actor.householdId });
  if (claim.kind === "payload-mismatch") {
    return processingError("IDEMPOTENCY_PAYLOAD_MISMATCH");
  }
  if (claim.kind === "completed") return claim.result;
  if (claim.kind === "in-progress") return receipts.waitForCompletion(receiptKey);
  const receivedAt = claim.receivedAt ?? input.requestedAt;
  const lease = { receiptKey, leaseToken: claim.leaseToken };
  const { credentialId } = credential;
  async function finish(result: ShortcutHttpRequestProcessingResult) {
    const saved = await receipts.finish({
      ...lease, result,
      ...(cardNotification && result.kind !== "classified" ? { cardNotification: { credentialId, status: notificationStatus(result) } } : {}),
    });
    return saved ? result : receipts.waitForCompletion(receiptKey);
  }

  try {
    const parsed = dependencies.parser.parse({
      message: input.normalizedMessage,
      receivedAt,
      zoneId: "Asia/Seoul",
    });
    // 잔액 전용 알림도 정상적으로 인식한 메시지입니다. 금액이나 진단 원문을 남기지 않습니다.
    if (parsed.kind === "Classified") return await finish({ kind: "classified" });
    if (parsed.kind === "Rejected") {
      // 진단이 지연되어도 같은 요청에 반환할 거부 결과를 먼저 확정합니다.
      const [result] = await Promise.all([
        finish(processingError(parsed.code)),
        retainRejection(parsed.code),
      ]);
      return result;
    }

    const suffix = parsed.kind === "Parsed" && parsed.localCurrencyType
      ? v1ReceiptSuffix(input.normalizedMessage, parsed.localCurrencyType)
      : undefined;
    const intake = await dependencies.intake.submit({
      ...(suffix ? { v1ReceiptSuffix: suffix } : {}),
      commandId,
      credentialId,
      payloadHash,
      requestedAt: receivedAt,
      actor: credential.actor,
      parsed,
    });
    let result: ShortcutHttpRequestProcessingResult;
    if (intake.kind === "device-saved") return await finish(intake);
    if (intake.kind === "retryable-failure") {
      result = processingError(
        "PAYMENT_INTAKE_TEMPORARILY_UNAVAILABLE",
        true,
      );
      return await finish(result);
    }
    if (intake.kind === "rejected") {
      result = processingError(intake.code);
    } else {
      const transaction = (() => {
        switch (intake.kind) {
          case "created":
            return {
              kind: "created" as const,
              transactionId: intake.transactionId,
            };
          case "duplicate":
            return {
              kind: "duplicate" as const,
              existingTransactionId: intake.existingTransactionId,
            };
          case "cancelled":
            return {
              kind: "cancelled" as const,
              transactionIds: intake.transactionIds,
            };
          case "needs-confirmation":
            return {
              kind: "needsConfirmation" as const,
              candidates: intake.captureLineageIds.map(
                (captureLineageId) => ({
                  kind: "captureLineage" as const,
                  captureLineageId,
                }),
              ),
            };
          case "cancellation-not-found":
            return {
              kind: "rejected" as const,
              code: "CANCELLATION_TARGET_NOT_FOUND" as const,
            };
        }
      })();
      const notification =
        intake.kind === "created" || intake.kind === "duplicate"
          ? {
              state: "queued" as const,
              targetMemberId: credential.actor.actingMemberId,
            }
          : { state: "not-requested" as const };
      result = {
        kind: "success",
        commandId,
        transaction,
        notification,
      };
    }
    return await finish(result);
  } catch (error) {
    const released = await receipts.finish(lease);
    if (!released) return receipts.waitForCompletion(receiptKey);
    throw error;
  }
}
