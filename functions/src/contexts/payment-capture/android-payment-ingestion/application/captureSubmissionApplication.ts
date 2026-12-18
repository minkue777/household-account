import type {
  CaptureBranchEnvelope,
  CaptureBranchSubmissionInputPort,
  CaptureTransactionBranchResult,
} from "./ports/in/captureBranchSubmissionInputPort";
import type {
  CaptureSourceEvidence,
  CaptureSubmissionCommand,
  CaptureSubmissionInputPort,
  CaptureSubmissionOutcome,
  CaptureSubmittedTransactionResult,
} from "./ports/in/captureSubmissionInputPort";
import { authorizeCaptureSubmission } from "./captureSubmissionAuthorization";
import {
  validateExplicitPaymentKind,
  type ExplicitPaymentKindValidation,
} from "../domain/policies/kakaoTalkPaymentKindPolicy";

export interface CaptureSubmissionDependencies {
  readonly branches: CaptureBranchSubmissionInputPort;
}

function sourceIdentity(source: CaptureSourceEvidence): string {
  return source.kind === "android-registered-package"
    ? JSON.stringify([
        source.kind,
        source.sourceType,
        source.packageName,
        source.registryVersion,
      ])
    : JSON.stringify([
        source.kind,
        source.sourceType,
        source.credentialIdHash,
      ]);
}

function seoulDate(instant: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(instant));
}

function validatePaymentKind(
  command: CaptureSubmissionCommand,
): ExplicitPaymentKindValidation {
  const envelope = command.envelope;
  const payment = envelope.paymentObservation;
  const source = envelope.sourceEvidence;
  return validateExplicitPaymentKind({
    paymentKind: command.paymentKind,
    ...(source.kind === "android-registered-package"
      ? { packageName: source.packageName }
      : {}),
    sourceType: source.sourceType,
    parserId: envelope.parser.parserId,
    parserVersion: envelope.parser.parserVersion,
    observationType: payment?.observationType,
    amountInWon: payment?.amountInWon,
    occurredLocalDate: payment?.occurredLocalDate,
    merchant: payment?.merchantEvidence.rawCandidate,
    cardEvidence: payment?.cardEvidence,
    localCurrencyType: payment?.localCurrencyType,
    dueDate: payment?.dueDate,
    hasBalance: envelope.balanceObservation !== undefined,
  });
}

// 구버전 복합 요청은 같은 결제도 별도 거래 ID와 지문을 사용했습니다.
// 원문이 확인된 요청은 이 표기로 거래 ID만 선택하며 기존 영수증과 충돌할 때만 옛 지문을 대조합니다.
export function v1ReceiptSuffix(text: string, currency: string): string | undefined {
  const pattern = currency === "sejong" ? /여민전\s*총\s*보유\s*잔액\s*([\d,]+)원/u : /(?:잔액\s*|보유\s*잔액\s*[:\s]*)([\d,]+)원/u;
  return pattern.exec(text.replace(/\p{Cf}/gu, ""))?.[1];
}

export function branchEnvelope(
  command: CaptureSubmissionCommand,
  householdId: string,
  creatorMemberId: string,
): CaptureBranchEnvelope {
  const envelope = command.envelope;
  const payment = envelope.paymentObservation;
  const legacyReceipt = envelope.balanceObservation ?? command.v1ReceiptSuffix;
  // 단축어의 기존 원장 지문은 유지하고, 복합 입력의 접수 영수증에만 서버 원문 해시를 씁니다.
  const payloadHash = command.verifiedRawPayloadHash ?? (command.v1ReceiptSuffix ? envelope.rawPayloadHash : undefined);
  const occurredAt =
    payment?.occurredLocalDate !== undefined &&
    payment.occurredLocalTime !== undefined
      ? `${payment.occurredLocalDate}T${payment.occurredLocalTime}:00+09:00`
      : envelope.observedAt;

  return {
    rootIdempotencyKey: command.rootIdempotencyKey,
    householdId,
    ...(payloadHash ? { verifiedRawInput: { creatorMemberId, payloadHash } } : {}),
    captureEnvelopeIdentity: {
      contractVersion: envelope.contractVersion,
      observationId: envelope.observationId,
      originChannel: envelope.originChannel,
      sourceIdentity: sourceIdentity(envelope.sourceEvidence),
      observedAt: envelope.observedAt,
      parserId: envelope.parser.parserId,
      parserVersion: envelope.parser.parserVersion,
      rawPayloadHash: envelope.rawPayloadHash,
    },
    ...(payment === undefined
      ? {}
      : {
          transactionBranch: {
            branchKey: payment.branchId,
            merchant: payment.merchantEvidence.rawCandidate,
            amountInWon: payment.amountInWon,
            occurredAt,
            accountingDate:
              payment.dueDate ??
              payment.occurredLocalDate ??
              seoulDate(envelope.observedAt),
            sourceType: envelope.sourceEvidence.sourceType,
            parser: envelope.parser,
            rawPayloadHash: envelope.rawPayloadHash,
            ...(payment.localCurrencyType === undefined
              ? {}
              : { localCurrencyType: payment.localCurrencyType }),
            captureContext: {
              ...(command.foreignPayment === undefined ? {} : { foreignPayment: command.foreignPayment }),
              ...(command.verifiedRawPayloadHash === undefined ? {} : {
                verifiedRawPayloadHash: command.verifiedRawPayloadHash,
              }),
              observationId: envelope.observationId,
              observationType: payment.observationType,
              ...(payment.observationType !== "approval" || command.approvalAmountInWon === undefined
                ? {}
                : { approvalAmountInWon: command.approvalAmountInWon }),
              ...(command.paymentKind === undefined
                ? {}
                : { paymentKind: command.paymentKind }),
              ...(command.paymentKind !== "bill" || payment.dueDate === undefined
                ? {}
                : { billDueDate: payment.dueDate }),
              ...(command.paymentKind !== "bill" || command.parsedMemo === undefined
                ? {}
                : { parsedMemo: command.parsedMemo }),
              originChannel: envelope.originChannel,
              creatorMemberId,
              ...(payment.cardEvidence === undefined
                ? {}
                : { cardEvidence: payment.cardEvidence }),
            },
          },
        }),
    ...(legacyReceipt ? { legacyReceipt } : {}),
  };
}

export function toCaptureSubmittedTransactionResult(
  result: CaptureTransactionBranchResult,
): CaptureSubmittedTransactionResult {
  switch (result.kind) {
    case "recorded":
      return {
        kind: "created",
        transactionId: result.transactionId,
        editable: result.editable,
        captureLineageId: result.captureLineageId,
        aggregateVersion: result.aggregateVersion,
        ...(result.quickEditSnapshot === undefined
          ? {}
          : { quickEditSnapshot: result.quickEditSnapshot }),
      };
    case "duplicate":
    case "cancelled":
    case "needsConfirmation":
    case "notFound":
      return result;
    case "rejected":
      return { kind: "rejected", code: result.code };
    case "retryable-failure":
      return { kind: "retryableFailure", code: result.code };
  }
}

export const retiredBalanceResult = { kind: "rejected", code: "BALANCE_TRACKING_DISABLED" } as const;

// 기기 처리 대기와 즉시 반영에 같은 검증을 적용한다.
export function validateCaptureSubmission(command: CaptureSubmissionCommand) {
  const authorization = authorizeCaptureSubmission({ actor: command.actor });
  if (authorization.kind !== "Authorized") return authorization;
  const payment = validatePaymentKind(command);
  if (payment.kind === "rejected") {
    return {
      kind: "success",
      value: {
        observationId: command.envelope.observationId,
        transactionResult: { kind: "rejected", code: payment.code },
        completion: "terminal",
      },
    } as const;
  }
  // 예전 앱의 잔액 단독 제출과 이미 봉인된 재시도는 권한 확인 후 무기록으로 끝냅니다.
  if (!command.envelope.paymentObservation && command.envelope.balanceObservation) {
    return { kind: "success", value: {
      observationId: command.envelope.observationId, completion: "terminal",
      balanceResult: retiredBalanceResult,
    } } as const;
  }
  return authorization;
}

class DefaultCaptureSubmissionApplication implements CaptureSubmissionInputPort {
  constructor(private readonly dependencies: CaptureSubmissionDependencies) {}

  async submit(
    command: CaptureSubmissionCommand,
  ): Promise<CaptureSubmissionOutcome> {
    const authorization = validateCaptureSubmission(command);
    if (authorization.kind !== "Authorized") return authorization;

    const result = await this.dependencies.branches.submit(
      branchEnvelope(
        command,
        authorization.householdId,
        authorization.creatorMemberId,
      ),
    );
    if (result.kind === "conflict") return result;

    return {
      kind: "success",
      value: {
        observationId: command.envelope.observationId,
        ...(result.transactionResult === undefined
          ? {}
          : {
              transactionResult: toCaptureSubmittedTransactionResult(
                result.transactionResult,
              ),
            }),
        ...(command.envelope.balanceObservation ? { balanceResult: retiredBalanceResult } : {}),
        completion: result.completion,
      },
    };
  }
}

export function createCaptureSubmissionApplication(
  dependencies: CaptureSubmissionDependencies,
): CaptureSubmissionInputPort {
  return new DefaultCaptureSubmissionApplication(dependencies);
}
