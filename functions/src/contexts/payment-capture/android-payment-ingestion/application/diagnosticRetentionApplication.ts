import { resolveActivePaymentSource } from "../domain/model/defaultPaymentSourceRegistry";
import { buildNotificationEnvelope } from "../domain/policies/buildNotificationEnvelope";
import { parseCityGasNotification } from "../domain/policies/parseCityGasBill";
import type { AndroidProviderParserInputPort } from "./ports/in/androidProviderParserInputPort";
import type {
  DiagnosticActor,
  DiagnosticCollectionResult,
  DiagnosticRetentionInputPort,
} from "./ports/in/diagnosticRetentionInputPort";
import type { DiagnosticDocumentStore } from "./ports/out/diagnosticDocumentStore";

function actorIsAuthenticated(actor: DiagnosticActor | undefined): actor is DiagnosticActor {
  return (
    actor !== undefined &&
    actor.householdId.trim() !== "" &&
    actor.memberId.trim() !== ""
  );
}

class DefaultDiagnosticRetentionApplication
  implements DiagnosticRetentionInputPort
{
  constructor(
    private readonly store: DiagnosticDocumentStore,
    private readonly parser: AndroidProviderParserInputPort,
  ) {}

  async collect(
    input: Parameters<DiagnosticRetentionInputPort["collect"]>[0],
  ): Promise<DiagnosticCollectionResult> {
    if (!actorIsAuthenticated(input.actor)) {
      return {
        kind: "Skipped",
        reason: "ACTOR_REQUIRED",
        businessOutcome: input.businessOutcome,
      };
    }
    const { notification, businessOutcome } = input;
    const source = resolveActivePaymentSource(notification.packageName);
    if (!source) {
      return {
        kind: "Skipped",
        reason: "SOURCE_NOT_REGISTERED",
        businessOutcome: input.businessOutcome,
      };
    }

    // 같은 서버 파서로 판정하되 환율 조회·카드 매칭·원장 반영은 실행하지 않는다.
    const raw = {
      packageName: notification.packageName,
      postedAt: new Date(notification.postedAtMillis).toISOString(),
      title: notification.title,
      text: notification.text,
      bigText: notification.bigText,
      textLines: notification.textLines,
    };
    // 다른 표시 필드에 인증 정보가 섞인 알림도 원문 전체를 제외한다.
    if ([raw.title, raw.text, raw.bigText, ...raw.textLines].some(value =>
      /인증\s*(?:번호|코드)|비밀번호|일회용\s*암호|\b(?:OTP|passcode|verification code)\b/iu.test(value))) {
      return { kind: "Skipped", reason: "NOT_PARSED", parserCode: "SENSITIVE_CONTENT", businessOutcome };
    }
    const envelope = buildNotificationEnvelope(raw);
    if (envelope.kind === "Ignored") {
      return { kind: "Skipped", reason: "NOT_PARSED", parserCode: envelope.code, businessOutcome };
    }
    const parsed = this.parser.parse({ source, notification: raw, clockNow: notification.collectedAt });
    const matched = parsed.kind === "Parsed" &&
      (parsed.payment || parsed.balance || parsed.foreignCurrencyPayment);
    if (!matched && !(source.supportsCityGasBill && parseCityGasNotification(raw))) {
      return {
        kind: "Skipped", reason: "NOT_PARSED", businessOutcome,
        parserCode: parsed.kind === "Parsed" ? "NO_PAYMENT_DATA" : parsed.code,
      };
    }

    let write: Awaited<ReturnType<DiagnosticDocumentStore["write"]>>;
    try {
      write = await this.store.write({
        actor: {
          householdId: input.actor.householdId,
          memberId: input.actor.memberId,
        },
        notification: {
          packageName: notification.packageName,
          sourceType: source.sourceType,
          title: notification.title,
          text: notification.text,
          bigText: notification.bigText,
          textLines: [...notification.textLines],
          fullText: envelope.envelope.parseText,
          postedAtMillis: notification.postedAtMillis,
          collectedAt: notification.collectedAt,
          ...(notification.captureFailure === undefined ? {} : {
            captureFailure: notification.captureFailure,
          }),
        },
      });
    } catch {
      write = { kind: "Failed" };
    }
    return write.kind === "Written"
      ? {
          kind: "Collected",
          diagnosticId: write.diagnosticId,
          businessOutcome: input.businessOutcome,
        }
      : {
          kind: "BestEffortFailure",
          code: "DIAGNOSTIC_WRITE_FAILED",
          businessOutcome: input.businessOutcome,
        };
  }
}

export function createDiagnosticRetentionApplication(
  store: DiagnosticDocumentStore,
  parser: AndroidProviderParserInputPort,
): DiagnosticRetentionInputPort {
  return new DefaultDiagnosticRetentionApplication(store, parser);
}
