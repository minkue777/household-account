import type {
  CaptureBalanceBranchResult,
  CaptureBranchEnvelope,
  CaptureBranchSubmissionInputPort,
  CaptureTransactionBranchResult,
} from "./ports/in/captureBranchSubmissionInputPort";
import type {
  CaptureSourceEvidence,
  CaptureSubmissionCommand,
  CaptureSubmissionInputPort,
  CaptureSubmissionOutcome,
  CaptureSubmittedBalanceResult,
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

export function branchEnvelope(
  command: CaptureSubmissionCommand,
  householdId: string,
  creatorMemberId: string,
): CaptureBranchEnvelope {
  const envelope = command.envelope;
  const payment = envelope.paymentObservation;
  const occurredAt =
    payment?.occurredLocalDate !== undefined &&
    payment.occurredLocalTime !== undefined
      ? `${payment.occurredLocalDate}T${payment.occurredLocalTime}:00+09:00`
      : envelope.observedAt;

  return {
    rootIdempotencyKey: command.rootIdempotencyKey,
    householdId,
    ...(command.verifiedRawPayloadHash === undefined ? {} : {
      verifiedRawInput: { creatorMemberId, payloadHash: command.verifiedRawPayloadHash },
    }),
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
    ...(envelope.balanceObservation === undefined
      ? {}
      : {
          balanceBranch: {
            branchKey: envelope.balanceObservation.branchId,
            observation: {
              contractVersion: "balance-observation.v1" as const,
              observationId: envelope.balanceObservation.branchId,
              localCurrencyType: envelope.balanceObservation.currencyType,
              balanceInWon: envelope.balanceObservation.balanceInWon,
              observedAt: envelope.balanceObservation.observedAt,
              sourceType: envelope.sourceEvidence.sourceType,
              parser: envelope.parser,
              rawPayloadHash: envelope.rawPayloadHash,
            },
          },
        }),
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

export function toCaptureSubmittedBalanceResult(
  result: CaptureBalanceBranchResult,
): CaptureSubmittedBalanceResult {
  return result.kind === "retryable-failure"
    ? { kind: "retryableFailure", code: result.code }
    : result;
}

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
        ...(result.balanceResult === undefined
          ? {}
          : {
              balanceResult: toCaptureSubmittedBalanceResult(
                result.balanceResult,
              ),
            }),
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
