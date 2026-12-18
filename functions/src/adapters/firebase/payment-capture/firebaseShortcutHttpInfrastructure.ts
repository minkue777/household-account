import { createHash, randomUUID } from "node:crypto";

import type * as firestore from "firebase-admin/firestore";
import { FieldValue } from "firebase-admin/firestore";

import {
  convertForeignPayment,
  type CaptureSubmissionCommand,
  type CaptureSubmissionInputPort,
} from "../../../contexts/payment-capture/android-payment-ingestion/public";
import type { PaymentExchangeRatePort } from "../../../contexts/payment-capture/android-payment-ingestion/application/ports/out/paymentExchangeRatePort";
import type { ShortcutCredentialLifecycleInputPort } from "../../../contexts/payment-capture/shortcut-ingestion/application/ports/in/shortcutCredentialLifecycleInputPort";
import type {
  ShortcutHttpCredentialAuthorizationPort,
  ShortcutHttpCredentialGatePort,
  ShortcutHttpHashPort,
  ShortcutHttpIngressGatePort,
  ShortcutHttpPaymentIntakePort,
  ShortcutHttpReceiptClaimResult,
  ShortcutHttpReceiptPort,
} from "../../../contexts/payment-capture/shortcut-ingestion/application/ports/out/shortcutHttpInboundPorts";
import type { ShortcutHttpRequestProcessingResult } from "../../../contexts/payment-capture/shortcut-ingestion/domain/model/shortcutHttpInbound";
import { HmacShortcutCredentialSecretAdapter } from "./firebaseShortcutCredentialInfrastructure";

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export class Sha256ShortcutHttpHashAdapter implements ShortcutHttpHashPort {
  hash(value: string): string {
    return sha256(value);
  }
}

export class FirebaseShortcutHttpCredentialAuthorizationAdapter
  implements ShortcutHttpCredentialAuthorizationPort
{
  constructor(private readonly lifecycle: ShortcutCredentialLifecycleInputPort) {}

  async authorize(input: {
    readonly bearerCredential: string | null;
    readonly requestedAt: string;
  }) {
    const credentialId =
      input.bearerCredential === null
        ? undefined
        : HmacShortcutCredentialSecretAdapter.credentialId(
            input.bearerCredential,
          );
    if (credentialId === undefined) {
      return { kind: "unauthenticated" as const, code: "AUTH_REQUIRED" as const };
    }
    const result = await this.lifecycle.authorize({
      bearerCredential: input.bearerCredential,
      requestedAt: input.requestedAt,
      distinguishReplacement: true,
    });
    if (result.kind === "authorized") {
      return {
        kind: "authorized" as const,
        credential: { credentialId, actor: result.actor },
      };
    }
    return result.kind === "forbidden"
      ? { kind: "forbidden" as const, code: result.code }
      : { kind: "unauthenticated" as const, code: result.code };
  }
}

export interface ShortcutIngressRateLimits {
  readonly maxIpRequestsPerMinute: number;
  readonly maxCredentialRequestsPerMinute: number;
  readonly maxCredentialRequestsPerDay: number;
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Invalid Shortcut rate limit: ${name}`);
  }
  return value;
}

function seoulDate(now: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

export class FirebaseShortcutIngressGateAdapter
  implements ShortcutHttpIngressGatePort, ShortcutHttpCredentialGatePort
{
  private readonly limits: ShortcutIngressRateLimits;

  constructor(
    private readonly database: firestore.Firestore,
    limits: ShortcutIngressRateLimits,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.limits = {
      maxIpRequestsPerMinute: positiveInteger(
        limits.maxIpRequestsPerMinute,
        "maxIpRequestsPerMinute",
      ),
      maxCredentialRequestsPerMinute: positiveInteger(
        limits.maxCredentialRequestsPerMinute,
        "maxCredentialRequestsPerMinute",
      ),
      maxCredentialRequestsPerDay: positiveInteger(
        limits.maxCredentialRequestsPerDay,
        "maxCredentialRequestsPerDay",
      ),
    };
  }

  async evaluateIp(remoteAddress: string) {
    const now = this.now();
    const minute = Math.floor(now.getTime() / 60_000);
    const allowed = await this.claim([
      {
        id: sha256(`ip-minute\u0000${remoteAddress}\u0000${minute}`),
        scope: "ip-minute",
        limit: this.limits.maxIpRequestsPerMinute,
        expiresAt: new Date((minute + 2) * 60_000),
      },
    ]);
    return allowed
      ? ({ kind: "allowed" } as const)
      : ({ kind: "rate-limited" } as const);
  }

  async evaluate(credentialId: string) {
    const now = this.now();
    const minute = Math.floor(now.getTime() / 60_000);
    const date = seoulDate(now);
    const outcome = await this.claimDetailed([
      {
        id: sha256(
          `credential-minute\u0000${credentialId}\u0000${minute}`,
        ),
        scope: "credential-minute",
        limit: this.limits.maxCredentialRequestsPerMinute,
        expiresAt: new Date((minute + 2) * 60_000),
      },
      {
        id: sha256(`credential-day\u0000${credentialId}\u0000${date}`),
        scope: "credential-day",
        limit: this.limits.maxCredentialRequestsPerDay,
        expiresAt: new Date(now.getTime() + 3 * 24 * 60 * 60_000),
      },
    ]);
    if (outcome === "allowed") return { kind: "allowed" as const };
    return outcome === "credential-day"
      ? ({ kind: "quota-exceeded" } as const)
      : ({ kind: "rate-limited" } as const);
  }

  private async claim(counters: readonly CounterClaim[]): Promise<boolean> {
    return (await this.claimDetailed(counters)) === "allowed";
  }

  private async claimDetailed(
    counters: readonly CounterClaim[],
  ): Promise<"allowed" | string> {
    return this.database.runTransaction(async (transaction) => {
      const references = counters.map((counter) =>
        this.database.collection("shortcutIngressCounters").doc(counter.id),
      );
      const snapshots = await transaction.getAll(...references);
      for (let index = 0; index < counters.length; index += 1) {
        const count = snapshots[index].data()?.count;
        if (typeof count === "number" && count >= counters[index].limit) {
          return counters[index].scope;
        }
      }
      for (let index = 0; index < counters.length; index += 1) {
        const counter = counters[index];
        const current = snapshots[index].data()?.count;
        transaction.set(
          references[index],
          {
            scope: counter.scope,
            count: typeof current === "number" ? current + 1 : 1,
            expiresAt: counter.expiresAt,
            updatedAt: FieldValue.serverTimestamp(),
            schemaVersion: 1,
          },
          { merge: true },
        );
      }
      return "allowed";
    });
  }
}

interface CounterClaim {
  readonly id: string;
  readonly scope: string;
  readonly limit: number;
  readonly expiresAt: Date;
}

const RECEIPT_LEASE_MS = 30_000;
const RECEIPT_RETENTION_MS = 3 * 24 * 60 * 60_000;

export class FirebaseShortcutHttpReceiptAdapter
  implements ShortcutHttpReceiptPort
{
  constructor(
    private readonly database: firestore.Firestore,
    private readonly mode: "ledger" | "device" = "ledger",
  ) {}

  private reference(receiptKey: string) {
    return this.database.collection("shortcutHttpReceipts").doc(sha256(receiptKey));
  }

  private async read(reference: firestore.DocumentReference, transaction?: firestore.Transaction) {
    if (this.mode === "ledger") return transaction ? transaction.get(reference) : reference.get();
    // 전환 전 완료한 요청은 결과를 열지 않고 같은 입력인지와 완료 여부만 확인한다.
    const [receipt] = await (transaction ?? this.database).getAll(reference, {
      fieldMask: ["householdId", "payloadHash", "status", "deviceReceipt", "receivedAt", "createdAt",
        "leaseToken", "leaseExpiresAt"],
    });
    return receipt;
  }

  private completed(data?: firestore.DocumentData): ShortcutHttpRequestProcessingResult | undefined {
    if (data?.status !== "completed") return;
    return data.deviceReceipt ?? (this.mode === "device" ? { kind: "already-processed" } : data.result);
  }

  private completedFields(result: ShortcutHttpRequestProcessingResult) {
    if (this.mode === "ledger") return { result };
    // 새 영수증에는 상태와 기존 고정 오류 코드만 넣는다. 결제 데이터는 수신함에만 봉인한다.
    if (result.kind === "error") return { deviceReceipt: { kind: result.kind, code: result.code, retryable: result.retryable } };
    if (result.kind === "device-saved" || result.kind === "classified") return { deviceReceipt: { kind: result.kind } };
    throw new Error("INVALID_DEVICE_RECEIPT");
  }

  async claim(input: {
    readonly receiptKey: string;
    readonly payloadHash: string;
    readonly receivedAt?: string;
    readonly householdId?: string;
  }): Promise<ShortcutHttpReceiptClaimResult> {
    const reference = this.reference(input.receiptKey);
    const leaseToken = randomUUID();
    return this.database.runTransaction(async (transaction) => {
      const snapshot = await this.read(reference, transaction);
      const now = Date.now();
      const data = snapshot.data();
      if (data !== undefined) {
        if (typeof data.householdId === "string" && input.householdId !== undefined && data.householdId !== input.householdId) return { kind: "payload-mismatch" } as const;
        if (data.payloadHash !== input.payloadHash) {
          return { kind: "payload-mismatch" } as const;
        }
        const result = this.completed(data);
        if (result) return { kind: "completed" as const, result };
        const lease =
          typeof data.leaseExpiresAt === "string"
            ? Date.parse(data.leaseExpiresAt)
            : Number.POSITIVE_INFINITY;
        if (Number.isFinite(lease) && lease > now) {
          return { kind: "in-progress" } as const;
        }
      }
      const receivedAt = typeof data?.receivedAt === "string" ? data.receivedAt : input.receivedAt ?? new Date(now).toISOString();
      transaction.set(reference, {
        receiptKeyHash: sha256(input.receiptKey),
        ...(input.householdId === undefined ? {} : { householdId: input.householdId }),
        payloadHash: input.payloadHash,
        receivedAt,
        status: "processing",
        leaseToken,
        leaseExpiresAt: new Date(now + RECEIPT_LEASE_MS).toISOString(),
        expiresAt: new Date(now + RECEIPT_RETENTION_MS),
        schemaVersion: 1,
        updatedAt: FieldValue.serverTimestamp(),
        createdAt: data?.createdAt ?? FieldValue.serverTimestamp(),
      });
      return { kind: "claimed", leaseToken, receivedAt } as const;
    });
  }

  async finish(input: Parameters<ShortcutHttpReceiptPort["finish"]>[0]): Promise<boolean> {
    const reference = this.reference(input.receiptKey);
    return this.database.runTransaction(async transaction => {
      const data = (await this.read(reference, transaction)).data();
      if (data?.status !== "processing" || data.leaseToken !== input.leaseToken) return false;
      const result = input.result;
      // 같은 키의 최신 알림 결과 하나만 남긴다. 재시도나 이전 요청의 늦은 완료로 되돌리지 않는다.
      if (input.cardNotification && typeof data.householdId === "string") {
        const credential = this.database.collection("households").doc(data.householdId)
          .collection("shortcutCredentials").doc(input.cardNotification.credentialId);
        const current = (await transaction.get(credential)).data();
        if (current?.status === "active" && typeof data.receivedAt === "string" &&
            (!current.cardNotificationAt || current.cardNotificationAt <= data.receivedAt)) {
          transaction.update(credential, {
            cardNotificationAt: data.receivedAt,
            cardNotificationStatus: input.cardNotification.status,
          });
        }
      }
      transaction.update(reference, {
        ...(data.householdId === undefined ? {} : { householdId: data.householdId }),
        ...(result === undefined || (result.kind === "error" && result.retryable)
          ? { status: "retryable" }
          : { status: "completed", ...this.completedFields(result), completedAt: new Date().toISOString() }),
        leaseExpiresAt: null,
        leaseToken: null,
        updatedAt: FieldValue.serverTimestamp(),
      });
      return true;
    });
  }

  async waitForCompletion(
    receiptKey: string,
  ): Promise<ShortcutHttpRequestProcessingResult> {
    const reference = this.reference(receiptKey);
    // 동시 접수 시 먼저 즉시 확인하고, 대기 시간 400ms의 마지막에도 완료 여부를 확인합니다.
    for (const delayMs of [0, 50, 75, 125, 150]) {
      if (delayMs > 0) await new Promise<void>(resolve => setTimeout(resolve, delayMs));
      const result = this.completed((await this.read(reference)).data());
      if (result) return result;
    }
    return {
      kind: "error",
      code: "PAYMENT_INTAKE_TEMPORARILY_UNAVAILABLE",
      retryable: true,
    };
  }
}

export class FirebaseShortcutCaptureIntakeAdapter
  implements ShortcutHttpPaymentIntakePort
{
  constructor(
    private readonly submissions: CaptureSubmissionInputPort,
    private readonly exchangeRates?: PaymentExchangeRatePort,
  ) {}

  async submit(input: Parameters<ShortcutHttpPaymentIntakePort["submit"]>[0]) {
    const { parsed } = input;
    const balance = "balance" in parsed ? parsed.balance : undefined;
    let payment = parsed.kind === "Parsed" ? parsed : undefined;
    let foreignPayment: CaptureSubmissionCommand["foreignPayment"];
    if (parsed.kind === "ForeignPayment") {
      const foreign = parsed.foreignCurrencyPayment;
      const converted = await convertForeignPayment(foreign, this.exchangeRates);
      if (converted === undefined) return { kind: "retryable-failure" as const };
      foreignPayment = converted.foreignPayment;
      payment = {
        kind: "Parsed",
        observationType: foreign.type,
        amountInWon: converted.amountInWon,
        occurredLocalDate: foreign.occurredLocalDate,
        occurredLocalTime: foreign.occurredLocalTime,
        merchant: foreign.merchant,
        cardEvidence: {
          companyLabel: foreign.cardCompany,
          ...(foreign.maskedCardToken === undefined ? {} : { maskedToken: foreign.maskedCardToken }),
        },
      };
    }
    const rawPayloadHash = `sha256:${input.payloadHash}`;
    const outcome = await this.submissions.submit({
      actor: {
        principalId: input.actor.principalUid,
        householdId: input.actor.householdId,
        actingMemberId: input.actor.actingMemberId,
        capabilities: ["paymentCapture:submit"],
      },
      rootIdempotencyKey: input.commandId,
      // 환율이 달라져도 최초 등록 금액을 유지하도록 원문으로 재전송을 판별합니다.
      ...(foreignPayment === undefined ? {} : { foreignPayment, verifiedRawPayloadHash: rawPayloadHash }),
      ...(payment?.observationType === "approval" && payment.approvalAmountInWon !== undefined
        ? { approvalAmountInWon: payment.approvalAmountInWon }
        : {}),
      envelope: {
        contractVersion: "capture-envelope.v1",
        observationId: input.commandId,
        originChannel: "ios-shortcut",
        sourceEvidence: {
          kind: "ios-shortcut-credential",
          sourceType: "ios-shortcut",
          credentialIdHash: `sha256:${sha256(input.credentialId)}`,
        },
        observedAt: input.requestedAt,
        parser: {
          parserId: "shortcut-card-message-parser",
          parserVersion: "1.4.0",
        },
        rawPayloadHash,
        ...(payment === undefined ? {} : {
          paymentObservation: {
            branchId: `${input.commandId}:payment`,
            observationType: payment.observationType,
            amountInWon: payment.amountInWon,
            occurredLocalDate: payment.occurredLocalDate,
            occurredLocalTime: payment.occurredLocalTime,
            zoneId: "Asia/Seoul",
            merchantEvidence: { rawCandidate: payment.merchant },
            cardEvidence: payment.cardEvidence,
            ...(payment.localCurrencyType === undefined ? {} : { localCurrencyType: payment.localCurrencyType }),
          },
        }),
        ...(balance === undefined ? {} : {
          balanceObservation: {
            branchId: `${input.commandId}:balance`,
            currencyType: balance.localCurrencyType,
            balanceInWon: balance.amountInWon,
            observedAt: input.requestedAt,
          },
        }),
      },
    }, input.credentialId);
    if (outcome.kind === "conflict") return { kind: "rejected" as const, code: "IDEMPOTENCY_PAYLOAD_MISMATCH" as const };
    if (outcome.kind === "Unauthenticated") return { kind: "rejected" as const, code: "AUTH_REQUIRED" as const };
    if (outcome.kind === "Forbidden") return { kind: "rejected" as const, code: "HOUSEHOLD_FORBIDDEN" as const };
    // 한쪽만 저장된 경우 HTTP 완료로 고정하지 않아야 다음 전송에서 실패한 쪽만 재시도합니다.
    if (outcome.value.completion === "partial-retryable") return { kind: "retryable-failure" as const };
    if (outcome.value.deviceProcessing === "queued") return { kind: "device-saved" as const };
    if (payment === undefined) {
      if (outcome.value.balanceResult?.kind === "recorded") return { kind: "balance-recorded" as const };
      if (outcome.value.balanceResult?.kind === "rejected") return { kind: "rejected" as const, code: "UNSUPPORTED_MESSAGE" as const };
      return { kind: "retryable-failure" as const };
    }
    const transaction = outcome.value.transactionResult;
    if (transaction?.kind === "created") {
      return { kind: "created" as const, transactionId: transaction.transactionId };
    }
    if (transaction?.kind === "duplicate") {
      return {
        kind: "duplicate" as const,
        existingTransactionId: transaction.existingTransactionId,
      };
    }
    if (transaction?.kind === "cancelled") {
      return {
        kind: "cancelled" as const,
        transactionIds: transaction.transactionIds,
      };
    }
    if (transaction?.kind === "needsConfirmation") {
      return {
        kind: "needs-confirmation" as const,
        captureLineageIds: transaction.captureLineageIds,
      };
    }
    if (transaction?.kind === "notFound") {
      return { kind: "cancellation-not-found" as const };
    }
    if (
      transaction?.kind === "rejected" &&
      (transaction.code === "CARD_NOT_REGISTERED_FOR_ACTOR" ||
        transaction.code === "CARD_NOT_REGISTERED")
    ) {
      return {
        kind: "rejected" as const,
        code: "CARD_NOT_REGISTERED_FOR_ACTOR" as const,
      };
    }
    return { kind: "retryable-failure" as const };
  }
}
