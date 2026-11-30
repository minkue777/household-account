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

export interface ShortcutHttpRequestProcessorDependencies {
  readonly credentials: ShortcutHttpCredentialAuthorizationPort;
  readonly credentialGate: ShortcutHttpCredentialGatePort;
  readonly parser: ShortcutHttpMessageParserPort;
  readonly intake: ShortcutHttpPaymentIntakePort;
  readonly receipts: ShortcutHttpReceiptPort;
  readonly hashes: ShortcutHttpHashPort;
  readonly messageDiagnostics?: ShortcutMessageDiagnosticPort;
}

function processingError(
  code: Extract<ShortcutHttpRequestProcessingResult, { kind: "error" }>["code"],
  retryable = false,
): ShortcutHttpRequestProcessingResult {
  return { kind: "error", code, retryable };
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

      const payloadHash = dependencies.hashes.hash(input.normalizedMessage);
      const retainMessage = async (
        parserOutcome: Parameters<
          ShortcutMessageDiagnosticPort["retain"]
        >[0]["parserOutcome"],
      ): Promise<void> => {
        try {
          await dependencies.messageDiagnostics?.retain({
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
        } catch {
          // 임시 진단 저장 실패가 결제 요청의 업무 결과를 바꾸면 안 됩니다.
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
      async function finish(result: ShortcutHttpRequestProcessingResult) {
        const saved = await dependencies.receipts.finish({ ...lease, result });
        return saved ? result : dependencies.receipts.waitForCompletion(receiptKey);
      }

      try {
        const parsed = dependencies.parser.parse({
          message: input.normalizedMessage,
          receivedAt,
          zoneId: "Asia/Seoul",
        });
        if (parsed.kind === "Rejected") {
          const result = processingError(parsed.code);
          const [response] = await Promise.all([
            finish(result),
            retainMessage({ kind: "rejected", code: parsed.code }),
          ]);
          return response;
        }

        const [intake] = await Promise.all([
          dependencies.intake.submit({
            commandId,
            credentialId: authorization.credential.credentialId,
            payloadHash,
            requestedAt: receivedAt,
            actor: authorization.credential.actor,
            parsed,
          }),
          retainMessage({ kind: "accepted" }),
        ]);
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
      }
    },
  };
}
