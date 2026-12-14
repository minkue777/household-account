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
import type { ShortcutHttpRequestProcessingResult } from "../domain/model/shortcutHttpInbound";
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
  readonly hashes: ShortcutHttpHashPort;
  readonly messageDiagnostics?: ShortcutMessageDiagnosticPort;
  readonly notificationTest?: { readonly until: number; readonly hashes: readonly string[] };
}

function processingError(
  code: Extract<ShortcutHttpRequestProcessingResult, { kind: "error" }>["code"],
  retryable = false,
): ShortcutHttpRequestProcessingResult {
  return { kind: "error", code, retryable };
}

function notificationStatus(result: ShortcutHttpRequestProcessingResult): CardNotificationStatus {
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
      const cardNotification = isShortcutNotification(input.normalizedMessage);
      let message = input.normalizedMessage;
      const test = dependencies.notificationTest;
      if (cardNotification && test && Date.parse(input.requestedAt) < test.until) {
        // 임시 실기기 확인용. 해당 키와 지정 문구가 모두 일치할 때만 대화방 제목 한 줄을 제거한다.
        const [marker, title, ...body] = message.split(/\r\n?|\n|\u2028|\u2029/u).map(line => line.trim());
        if (marker === "[카드알림]" && title && body[0] === "[Web발신]" &&
            test.hashes.includes(dependencies.hashes.hash([authorization.credential.credentialId, title, ...body].join("\n")))) {
          message = [marker, ...body].join("\n");
        }
      }
      const payloadHash = dependencies.hashes.hash(message);
      const retainMessage = async (
        parserOutcome: Parameters<
          ShortcutMessageDiagnosticPort["retain"]
        >[0]["parserOutcome"],
      ): Promise<void> => {
        if (cardNotification || !dependencies.messageDiagnostics) return;
        const deadline = Date.parse(input.requestedAt) + SHORTCUT_HTTP_TIMEOUT_SECONDS * 1_000 - RESPONSE_RESERVE_MS;
        const remaining = Math.max(0, Math.min(DIAGNOSTIC_WAIT_MS, deadline - Date.now()));
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const write = dependencies.messageDiagnostics.retain({
            actor: authorization.credential.actor,
            credentialIdHash: dependencies.hashes.hash(
              authorization.credential.credentialId,
            ),
            payloadHash,
            rawMessage: input.diagnosticRawMessage,
            normalizedMessage: input.normalizedMessage,
            parserOutcome,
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
      const receiptKey = `${authorization.credential.credentialId}:${logicalKey}`;
      const commandId = `shortcut-command-${dependencies.hashes
        .hash(receiptKey)
        .slice(0, 24)}`;
      const claim = await dependencies.receipts.claim({ receiptKey, payloadHash, receivedAt: input.requestedAt, householdId: authorization.credential.actor.householdId });
      if (claim.kind === "payload-mismatch") {
        return processingError("IDEMPOTENCY_PAYLOAD_MISMATCH");
      }
      if (claim.kind === "completed") return claim.result;
      if (claim.kind === "in-progress") return dependencies.receipts.waitForCompletion(receiptKey);
      const receivedAt = claim.receivedAt ?? input.requestedAt;
      const lease = { receiptKey, leaseToken: claim.leaseToken };
      const { credentialId } = authorization.credential;
      async function finish(result: ShortcutHttpRequestProcessingResult) {
        const saved = await dependencies.receipts.finish({
          ...lease, result,
          ...(cardNotification ? { cardNotification: { credentialId, status: notificationStatus(result) } } : {}),
        });
        return saved ? result : dependencies.receipts.waitForCompletion(receiptKey);
      }

      let diagnostic: Promise<void> | undefined;
      try {
        const parsed = dependencies.parser.parse({
          message,
          receivedAt,
          zoneId: "Asia/Seoul",
        });
        if (parsed.kind === "Rejected") {
          const response = finish(processingError(parsed.code));
          diagnostic = retainMessage({ kind: "rejected", code: parsed.code });
          return await response;
        }

        const payment = dependencies.intake.submit({
          commandId,
          credentialId: authorization.credential.credentialId,
          payloadHash,
          requestedAt: receivedAt,
          actor: authorization.credential.actor,
          parsed,
        });
        diagnostic = retainMessage({ kind: "accepted" });
        const intake = await payment;
        let result: ShortcutHttpRequestProcessingResult;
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
                  targetMemberId:
                    authorization.credential.actor.actingMemberId,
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
        const released = await dependencies.receipts.finish(lease);
        if (!released) return dependencies.receipts.waitForCompletion(receiptKey);
        throw error;
      } finally {
        // 결제·거부 결과의 확정은 진단을 기다리지 않습니다. 응답 전에 남은 시간만 사용합니다.
        await diagnostic;
      }
    },
  };
}
