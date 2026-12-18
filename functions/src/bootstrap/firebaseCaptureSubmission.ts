import { AsyncLocalStorage } from "node:async_hooks";
import { PaymentExchangeRateReader } from "../adapters/http/paymentExchangeRateReader";
import * as functions from "firebase-functions/v1";

import { isKmsAccountRequest, usesDeviceKey } from "../adapters/firebase/privacy/deviceOnly";
import { deviceWorkFor } from "../adapters/firebase/privacy/deviceWork";
import { recordedEventId } from "../adapters/firebase/payment-capture/firebaseCaptureApproval";
import { submitDeviceCapture, runAsCaptureSender } from "../adapters/firebase/payment-capture/deviceCapture";
import { applyDeviceCapture, DeviceReplayAccess, type DeviceReplayActor, type DeviceReplayInput } from "../adapters/firebase/payment-capture/deviceCaptureReplay";
import {
  CoalescingCaptureConfigurationQuery,
  FirebaseCaptureConfigurationQuery,
} from "../adapters/firebase/payment-capture/firebaseCaptureConfigurationQuery";
import { FirebaseCaptureLedgerPersistence } from "../adapters/firebase/payment-capture/firebaseCaptureLedgerPersistence";
import { withQuickEditCategories } from "../adapters/firebase/payment-capture/quickEditCategories";
import {
  FirebaseCaptureMembershipResolver,
  FirebaseCaptureWriteAccess,
  type CaptureMembershipResolution,
  type CaptureMembershipResolver,
} from "../adapters/firebase/payment-capture/firebaseCaptureMembershipResolver";
import {
  FirebaseCaptureSubmissionReceiptStore,
  Sha256CapturePayloadFingerprint,
} from "../adapters/firebase/payment-capture/firebaseCaptureSubmissionReceiptStore";
import {
  CaptureEnvelopeValidationError,
  decodeCaptureEnvelope,
} from "../adapters/firebase/payment-capture/captureEnvelopeDecoder";
import {
  AndroidRawNotificationValidationError,
  decodeAndroidRawNotification,
} from "../adapters/firebase/payment-capture/androidRawNotificationDecoder";
import { Sha256AndroidRawNotificationHasher } from "../adapters/crypto/payment-capture/sha256AndroidRawNotificationHasher";
import { FirebaseLocalCurrencyBalanceStore } from "../adapters/firebase/local-currency/firebaseLocalCurrencyBalanceStore";
import { createCaptureBranchSubmissionApplication } from "../contexts/payment-capture/android-payment-ingestion/application/captureBranchSubmissionApplication";
import type { CaptureTransactionBranchResult } from "../contexts/payment-capture/android-payment-ingestion/application/ports/in/captureBranchSubmissionInputPort";
import { createCaptureSubmissionApplication, validateCaptureSubmission } from "../contexts/payment-capture/android-payment-ingestion/application/captureSubmissionApplication";
import { CaptureMembershipLost, type CaptureApprovalActor } from "../contexts/payment-capture/android-payment-ingestion/application/ports/in/captureAuthorizationInputPort";
import { createCaptureTransactionGatewayApplication } from "../contexts/payment-capture/android-payment-ingestion/application/captureTransactionGatewayApplication";
import { createAndroidProviderParserApplication } from "../contexts/payment-capture/android-payment-ingestion/application/androidProviderParserApplication";
import { createAndroidRawNotificationSubmissionApplication } from "../contexts/payment-capture/android-payment-ingestion/application/androidRawNotificationSubmissionApplication";
import type {
  CaptureConfigurationQueryPort,
} from "../contexts/payment-capture/android-payment-ingestion/application/ports/out/captureConfigurationQueryPort";
import type { AndroidRawNotificationSubmissionInputPort } from "../contexts/payment-capture/android-payment-ingestion/application/ports/in/androidRawNotificationSubmissionInputPort";
import type {
  CaptureEnvelopeInput,
  CaptureSubmissionCommand,
  CaptureSubmissionInputPort,
  CaptureSubmissionOutcome,
  CaptureSubmissionResult,
} from "../contexts/payment-capture/android-payment-ingestion/application/ports/in/captureSubmissionInputPort";
import { validateAndroidCaptureSource } from "../contexts/payment-capture/android-payment-ingestion/application/validateAndroidCaptureSource";
import { createBalanceObservationIntakeApplication } from "../contexts/household-finance/local-currency/application/balanceObservationIntakeApplication";
import { createLocalCurrencyBalanceApplication } from "../contexts/household-finance/local-currency/application/localCurrencyBalanceApplication";
import { resolvePaymentOccurrenceYear } from "../contexts/payment-capture/intake/public";
import { db, REGION } from "../config";
import {
  correlationIdFromOpaqueValue,
  measureCurrentInteractiveLatency,
  setCurrentInteractiveLatencyOperation,
  startInteractiveLatencyInvocation,
} from "../observability/interactiveLatency";
import {
  withCaptureConfigurationLatency,
  withCapturePersistenceLatency,
  withCaptureReceiptLatency,
} from "./captureInteractiveLatency";

export type CaptureCallableErrorCode =
  | "unauthenticated"
  | "permission-denied"
  | "invalid-argument"
  | "already-exists"
  | "internal";

export class CaptureCallableRejection extends Error {
  constructor(
    readonly callableCode: CaptureCallableErrorCode,
    readonly domainCode: string,
    readonly details?: Readonly<Record<string, unknown>>,
  ) {
    super(domainCode);
    this.name = "CaptureCallableRejection";
  }
}

export interface CaptureSubmissionWireResponse {
  readonly contractVersion: "capture-submission-response.v1";
  readonly result: CaptureSubmissionResult;
}

export interface CaptureSubmissionCallableHandler {
  handle(input: {
    readonly principalUid?: string;
    readonly authToken?: Readonly<Record<string, unknown>>;
    readonly data: unknown;
  }): Promise<CaptureSubmissionWireResponse>;
}

export interface AndroidRawNotificationCallableHandler {
  handle(input: {
    readonly principalUid?: string;
    readonly authToken?: Readonly<Record<string, unknown>>;
    readonly data: unknown;
  }): Promise<CaptureSubmissionWireResponse>;
}

const RAW_NOTIFICATION_CORRELATION_ID_PATTERN =
  /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

export function correlationIdForAndroidRawNotificationRequest(
  data: unknown,
): string | undefined {
  try {
    if (typeof data !== "object" || data === null || Array.isArray(data)) {
      return undefined;
    }
    const observationId = (data as Record<string, unknown>).observationId;
    return typeof observationId === "string" &&
      RAW_NOTIFICATION_CORRELATION_ID_PATTERN.test(observationId)
      ? correlationIdFromOpaqueValue(observationId)
      : undefined;
  } catch {
    return undefined;
  }
}

function responseFromOutcome(
  outcome: Awaited<ReturnType<CaptureSubmissionInputPort["submit"]>>,
): CaptureSubmissionWireResponse {
  if (outcome.kind === "conflict") {
    throw new CaptureCallableRejection("already-exists", outcome.code);
  }
  if (outcome.kind === "Unauthenticated") {
    throw new CaptureCallableRejection("unauthenticated", outcome.code);
  }
  if (outcome.kind === "Forbidden") {
    throw new CaptureCallableRejection("permission-denied", outcome.code);
  }
  return {
    contractVersion: "capture-submission-response.v1",
    result: outcome.value,
  };
}

function rejectedBySource(
  envelope: CaptureEnvelopeInput,
  code: string,
): CaptureSubmissionResult {
  return {
    observationId: envelope.observationId,
    ...(envelope.paymentObservation === undefined
      ? {}
      : { transactionResult: { kind: "rejected" as const, code } }),
    ...(envelope.balanceObservation === undefined
      ? {}
      : { balanceResult: { kind: "rejected" as const, code } }),
    completion: "terminal",
  };
}

function captureActor(membership: Extract<CaptureMembershipResolution, { kind: "active" }>): CaptureApprovalActor {
  return {
    principalId: membership.principalUid,
    householdId: membership.householdId,
    actingMemberId: membership.memberId,
    capabilities: ["paymentCapture:submit"],
    ...(membership.membershipGeneration ? { membershipGeneration: membership.membershipGeneration } : {}),
  };
}

async function submitAndroid<T>(actor: CaptureApprovalActor, submit: () => Promise<T>) {
  try {
    return await runAsCaptureSender(db, actor, submit);
  } catch (error) {
    if (error instanceof CaptureMembershipLost) throw new CaptureCallableRejection("permission-denied", "ACTOR_MISMATCH");
    throw error;
  }
}

export function createCaptureSubmissionCallableHandler(input: {
  readonly memberships: CaptureMembershipResolver;
  readonly submissions: CaptureSubmissionInputPort;
  readonly decode?: (data: unknown) => CaptureEnvelopeInput;
}): CaptureSubmissionCallableHandler {
  return {
    async handle(request): Promise<CaptureSubmissionWireResponse> {
      const membership = await measureCurrentInteractiveLatency(
        "capture-membership",
        () => input.memberships.resolve(request.principalUid, request.authToken),
      );
      if (membership.kind === "unauthenticated") {
        throw new CaptureCallableRejection("unauthenticated", membership.code);
      }
      if (membership.kind === "forbidden") {
        throw new CaptureCallableRejection("permission-denied", membership.code);
      }

      let envelope: CaptureEnvelopeInput;
      try {
        envelope = (input.decode ?? decodeCaptureEnvelope)(request.data);
      } catch (error) {
        if (error instanceof CaptureEnvelopeValidationError) {
          throw new CaptureCallableRejection(
            "invalid-argument",
            error.code,
            { path: error.path },
          );
        }
        throw error;
      }

      const source = validateAndroidCaptureSource(envelope);
      if (source.kind === "rejected") {
        return {
          contractVersion: "capture-submission-response.v1",
          result: rejectedBySource(envelope, source.code),
        };
      }

      const actor = captureActor(membership);
      const outcome = await submitAndroid(actor, () => input.submissions.submit({
        actor,
        rootIdempotencyKey: envelope.observationId,
        envelope,
      }));
      return responseFromOutcome(outcome);
    },
  };
}

// 원문 해시, 승인 영수증, 지연 처리 봉투 어디에도 편집 토큰을 넣지 않습니다.
const nativeQuickEdit = new AsyncLocalStorage<string | undefined>();

export function createAndroidRawNotificationCallableHandler(input: {
  readonly memberships: CaptureMembershipResolver;
  readonly submissions: AndroidRawNotificationSubmissionInputPort;
  readonly decode?: typeof decodeAndroidRawNotification;
}): AndroidRawNotificationCallableHandler {
  return {
    async handle(request): Promise<CaptureSubmissionWireResponse> {
      const membership = await measureCurrentInteractiveLatency(
        "capture-membership",
        () => input.memberships.resolve(request.principalUid, request.authToken),
      );
      if (membership.kind === "unauthenticated") {
        throw new CaptureCallableRejection("unauthenticated", membership.code);
      }
      if (membership.kind === "forbidden") {
        throw new CaptureCallableRejection("permission-denied", membership.code);
      }

      let decoded: ReturnType<typeof decodeAndroidRawNotification>;
      try {
        decoded = (input.decode ?? decodeAndroidRawNotification)(request.data);
      } catch (error) {
        if (error instanceof AndroidRawNotificationValidationError) {
          throw new CaptureCallableRejection("invalid-argument", error.code, {
            path: error.path,
          });
        }
        throw error;
      }

      const actor = captureActor(membership);
      const { nativeQuickEdit: token, ...raw } = decoded;
      const outcome = await measureCurrentInteractiveLatency("handler", () =>
        submitAndroid(actor, () => nativeQuickEdit.run(token, () => input.submissions.submit({ actor, input: raw }))),
      );
      return responseFromOutcome(outcome);
    },
  };
}

function createFirebaseCaptureConfigurationQuery(): CoalescingCaptureConfigurationQuery {
  return new CoalescingCaptureConfigurationQuery(
    withCaptureConfigurationLatency(
      new FirebaseCaptureConfigurationQuery(db),
    ),
  );
}

function ledgerSubmissions(configuration: CaptureConfigurationQueryPort, access?: FirebaseCaptureWriteAccess,
  recorded?: CaptureTransactionBranchResult) {
  const localCurrencyBalances = createLocalCurrencyBalanceApplication(
    new FirebaseLocalCurrencyBalanceStore(db, access instanceof DeviceReplayAccess ? transaction => access.check(transaction) : undefined),
    { now: () => new Date().toISOString() },
  );
  return createCaptureSubmissionApplication({
    branches: createCaptureBranchSubmissionApplication({
      receipts: withCaptureReceiptLatency(
        new FirebaseCaptureSubmissionReceiptStore(db, undefined, access),
      ),
      payloads: new Sha256CapturePayloadFingerprint(),
      transactions: recorded ? { record: async () => recorded } : createCaptureTransactionGatewayApplication({
        configuration,
        ledger: withCapturePersistenceLatency(
          new FirebaseCaptureLedgerPersistence(db, access),
        ),
      }),
      balances: createBalanceObservationIntakeApplication({
        balances: localCurrencyBalances,
      }),
    }),
  });
}

// 기기 동반 요청에서만 호출한다. 기기가 돌려준 입력은 수신함과 대조한 뒤 기존 원장에 제출한다.
export function replayDeviceCapture(actor: DeviceReplayActor, input: DeviceReplayInput) {
  const session = deviceWorkFor(actor.householdId);
  if (!usesDeviceKey(actor.householdId) || !session || session.subject.uid !== actor.principalUid || session.subject.memberId !== actor.actingMemberId) {
    throw new CaptureMembershipLost();
  }
  return applyDeviceCapture(db, actor, input, async (command, access, recorded) => {
    const port = ledgerSubmissions(createFirebaseCaptureConfigurationQuery(), access, recorded);
    const outcome = await port.submit(command);
    await dispatchCaptureNotification(actor.householdId, command, outcome);
    return outcome;
  });
}

async function dispatchCaptureNotification(householdId: string, command: CaptureSubmissionCommand, outcome: CaptureSubmissionOutcome) {
  const result = outcome.kind === "success" && outcome.value.completion === "terminal" ? outcome.value.transactionResult : undefined;
  const { paymentObservation, originChannel, balanceObservation } = command.envelope;
  if (paymentObservation && result?.kind === "created" &&
      (originChannel === "ios-shortcut" || /^\d{4}$/.test(paymentObservation.cardEvidence?.maskedToken ?? ""))) {
    const downstreamKey = originChannel === "android-notification" && !balanceObservation
      ? command.rootIdempotencyKey : paymentObservation.branchId;
    const { dispatchDeviceNotification } = await import("./firebaseNotificationOutbox");
    await dispatchDeviceNotification(householdId, recordedEventId(householdId, downstreamKey), result.transactionId);
  } else if (result?.kind === "duplicate" && result.followUp.kind === "outboxQueued") {
    const { dispatchDeviceNotification } = await import("./firebaseNotificationOutbox");
    await dispatchDeviceNotification(householdId, result.followUp.eventId, result.existingTransactionId);
  }
}

export function createFirebaseCaptureSubmissionPort(
  configuration: CaptureConfigurationQueryPort =
    createFirebaseCaptureConfigurationQuery(),
): CaptureSubmissionInputPort {
  return {
    async submit(command, credentialId) {
      const { actor, envelope } = command;
      if (actor?.householdId && usesDeviceKey(actor.householdId)) {
        return saveDeviceCapture(command, credentialId);
      }
      if (!actor) return { kind: "Unauthenticated", code: "AUTH_REQUIRED" };
      try {
        const androidPayment = envelope.originChannel === "android-notification" && envelope.paymentObservation;
        const access = androidPayment ? new FirebaseCaptureWriteAccess(captureMemberships, actor) : undefined;
        const submit = () => ledgerSubmissions(configuration, access).submit(command);
        const outcome = androidPayment && androidPayment.observationType === "approval"
          ? await withQuickEditCategories(db, actor, submit)
          : await submit();
        if (actor.householdId && isKmsAccountRequest(actor.householdId)) {
          await dispatchCaptureNotification(actor.householdId, command, outcome);
        }
        return outcome;
      } catch (error) {
        if (error instanceof CaptureMembershipLost) return { kind: "Forbidden", code: "ACTOR_MISMATCH" };
        throw error;
      }
    },
  };
}

const saveDeviceCapture: CaptureSubmissionInputPort["submit"] = async (command, credentialId) => {
  const validation = validateCaptureSubmission(command);
  if (validation.kind !== "Authorized") return validation;
  let saved;
  try {
    saved = await submitDeviceCapture(db, command, credentialId, async (householdId, approval) => {
      const { dispatchCapturePreview } = await import("./firebaseNotificationOutbox");
      await dispatchCapturePreview(householdId, approval.eventId, approval.transactionId, approval.preview);
    }, nativeQuickEdit.getStore());
    if (saved === "conflict") return { kind: "conflict", code: "IDEMPOTENCY_PAYLOAD_MISMATCH" };
  } catch (error) {
    if (error instanceof CaptureMembershipLost) return { kind: "Forbidden", code: "ACTOR_MISMATCH" };
    throw error;
  }
  const { envelope } = command;
  if (typeof saved === "object") return { kind: "success", value: {
    observationId: envelope.observationId, completion: "terminal", transactionResult: saved,
  } };
  // 이전 앱과 기기 처리가 필요한 승인에는 기존 응답을 유지합니다.
  const typed = envelope.originChannel === "android-notification" && !command.verifiedRawPayloadHash;
  const deferred = { kind: "rejected", code: "DEVICE_PROCESSING_QUEUED" } as const;
  return { kind: "success", value: {
    observationId: envelope.observationId, completion: "terminal", deviceProcessing: "queued",
    ...(saved === "queued" && envelope.originChannel === "android-notification" &&
        envelope.paymentObservation?.observationType === "approval" ? { quickEditPending: true } : {}),
    ...(typed && envelope.paymentObservation ? { transactionResult: deferred } : {}),
    ...(typed && envelope.balanceObservation ? { balanceResult: deferred } : {}),
  } };
};

const captureMemberships = new FirebaseCaptureMembershipResolver(db);
const captureConfiguration = createFirebaseCaptureConfigurationQuery();
const captureSubmissions =
  createFirebaseCaptureSubmissionPort(captureConfiguration);

const captureSubmissionHandler = createCaptureSubmissionCallableHandler({
  memberships: captureMemberships,
  submissions: captureSubmissions,
});

const rawNotificationSubmissionHandler =
  createAndroidRawNotificationCallableHandler({
    memberships: captureMemberships,
    submissions: createAndroidRawNotificationSubmissionApplication({
      parser: createAndroidProviderParserApplication({
        resolveOccurrenceYear: resolvePaymentOccurrenceYear,
      }),
      submissions: captureSubmissions,
      payloads: new Sha256AndroidRawNotificationHasher(),
      clock: { now: () => new Date().toISOString() },
      configurationPrefetch: {
        prefetch(input) {
          if (!usesDeviceKey(input.householdId)) captureConfiguration.prefetch(input);
        },
      },
      exchangeRates: new PaymentExchangeRateReader(),
    }),
  });

export const submitCaptureEnvelope = functions
  .region(REGION)
  .runWith({ enforceAppCheck: true })
  .https.onCall(async (data, context): Promise<CaptureSubmissionWireResponse> => {
    try {
      return await captureSubmissionHandler.handle({
        ...(context.auth?.uid === undefined
          ? {}
          : { principalUid: context.auth.uid }),
        ...(context.auth?.token === undefined
          ? {}
          : { authToken: context.auth.token }),
        data,
      });
    } catch (error) {
      if (error instanceof CaptureCallableRejection) {
        throw new functions.https.HttpsError(
          error.callableCode,
          error.domainCode,
          error.details,
        );
      }
      throw new functions.https.HttpsError(
        "internal",
        "CAPTURE_SUBMISSION_UNAVAILABLE",
      );
    }
  });

export const submitAndroidRawNotification = functions
  .region(REGION)
  .runWith({ enforceAppCheck: true })
  .https.onCall(async (data, context): Promise<CaptureSubmissionWireResponse> => {
    const latency = startInteractiveLatencyInvocation(
      "submitAndroidRawNotification",
      { correlationId: correlationIdForAndroidRawNotificationRequest(data) },
    );
    return latency.run(async () => {
      setCurrentInteractiveLatencyOperation(
        "payment-capture.submit-android-raw-notification.v1",
      );
      try {
        const response = await rawNotificationSubmissionHandler.handle({
          ...(context.auth?.uid === undefined
            ? {}
            : { principalUid: context.auth.uid }),
          ...(context.auth?.token === undefined
            ? {}
            : { authToken: context.auth.token }),
          data,
        });
        latency.complete("succeeded");
        return response;
      } catch (error) {
        if (error instanceof CaptureCallableRejection) {
          latency.complete("rejected");
          throw new functions.https.HttpsError(
            error.callableCode,
            error.domainCode,
            error.details,
          );
        }
        latency.complete("failed");
        throw new functions.https.HttpsError(
          "internal",
          "RAW_NOTIFICATION_SUBMISSION_UNAVAILABLE",
        );
      }
    });
  });
