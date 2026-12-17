import { resolveActivePaymentSource } from "../domain/model/defaultPaymentSourceRegistry";
import { buildNotificationEnvelope } from "../domain/policies/buildNotificationEnvelope";
import { containsSensitiveNotificationContent } from "../domain/policies/containsSensitiveNotificationContent";
import { isKbPayUsageNotification } from "../domain/policies/isKbPayUsageNotification";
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
    if (containsSensitiveNotificationContent([raw.title, raw.text, raw.bigText, ...raw.textLines].join("\n"))) {
      return { kind: "Skipped", reason: "EXCLUDED", parserCode: "SENSITIVE_CONTENT", businessOutcome };
    }
    const envelope = buildNotificationEnvelope(raw);
    if (envelope.kind === "Ignored") {
      return { kind: "Skipped", reason: "EXCLUDED", parserCode: envelope.code, businessOutcome };
    }
    // 금융 앱의 걸음 수 알림과 문자·카톡의 일반 대화는 진단에 보존하지 않는다.
    const { parseText, selectedBody } = envelope.envelope;
    const lumpSum = /(?:^|\s)하나(?:카드)?\([0-9*xX＊]{4}\)\s/u.test(selectedBody) &&
      /일시불\s+[\d,]+원/u.test(selectedBody);
    if (
      (!selectedBody && raw.title.trim() === "null") ||
      (source.sourceType === "toss-bank" && /^\d[\d,]*\s*걸음$/u.test(raw.title.trim())) ||
      (source.sourceType === "kakao-talk-financial-message" && !lumpSum &&
        (!/\d\s*원/u.test(selectedBody) || !/승인|취소|도시가스(?:\s*요금)?\s*청구/u.test(selectedBody) ||
          !/도시가스|[가-힣A-Za-z]+카드|(?:KB|NH|삼성|하나|현대|롯데|신한|우리|국민|농협|BC)\s*\(?[\d*xX＊]{4}|일시불|할부|누적|지역화폐|페이|결제내역/u.test(parseText))) ||
      (source.sourceType === "sms-card-message" && !lumpSum &&
        (/[?？]\s*$/u.test(selectedBody) || !/\d\s*원/u.test(parseText) || !/승인|취소|결제|사용|납부|잔액|캐시백/u.test(parseText)))
    ) {
      return { kind: "Skipped", reason: "EXCLUDED", parserCode: "NOT_PAYMENT_CANDIDATE", businessOutcome };
    }
    const parsed = this.parser.parse({ source, notification: raw, clockNow: notification.collectedAt });
    if (parsed.kind === "Parsed" || (source.supportsCityGasBill && parseCityGasNotification(raw))) {
      return { kind: "Skipped", reason: "PARSED", businessOutcome };
    }
    if (parsed.notice || source.sourceType === "bank-notice" ||
        source.packageName === "com.kbcard.cxh.appcard" || isKbPayUsageNotification(selectedBody) ||
        parsed.code === "PREAUTHORIZATION" || parsed.code === "PROMOTION") {
      return { kind: "Skipped", reason: "EXCLUDED", parserCode: parsed.code, businessOutcome };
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
          parserRejectionCode: parsed.code,
          title: notification.title,
          text: notification.text,
          bigText: notification.bigText,
          textLines: [...notification.textLines],
          fullText: parseText,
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
