import { v1ReceiptSuffix } from "./captureSubmissionApplication";
import { buildNotificationEnvelope } from "../domain/policies/buildNotificationEnvelope";
import { androidGyeonggiBalance } from "../domain/parsers/localCurrencyProviderParsers";
import { isPaymentPromotion } from "../domain/parsers/paymentMessageParser";
import { parseCityGasNotification } from "../domain/policies/parseCityGasBill";
import { KAKAO_TALK_FINANCIAL_SOURCE } from "../domain/policies/kakaoTalkPaymentKindPolicy";
import type { AndroidProviderParseResult } from "../domain/model/androidProviderParser";
import { readForeignPayment, type ForeignPayment } from "../../../household-finance/ledger/public";
import type { PaymentExchangeRatePort } from "./ports/out/paymentExchangeRatePort";
import {
  ANDROID_PAYMENT_SOURCE_REGISTRY,
  resolveActivePaymentSource,
  type AndroidPaymentSourceRegistryEntry,
} from "../domain/model/defaultPaymentSourceRegistry";
import type { AndroidProviderParserInputPort } from "./ports/in/androidProviderParserInputPort";
import type {
  AndroidRawNotificationInput,
  AndroidRawNotificationSubmissionInputPort,
  SubmitAndroidRawNotificationCommand,
} from "./ports/in/androidRawNotificationSubmissionInputPort";
import type {
  CaptureEnvelopeInput,
  CapturePaymentObservation,
  CaptureSubmissionInputPort,
  CaptureSubmissionOutcome,
} from "./ports/in/captureSubmissionInputPort";
import type { AndroidRawNotificationHashPort } from "./ports/out/androidRawNotificationHashPort";
import type { CaptureConfigurationPrefetchPort } from "./ports/out/captureConfigurationQueryPort";

export interface AndroidRawNotificationSubmissionDependencies {
  readonly parser: AndroidProviderParserInputPort;
  readonly submissions: CaptureSubmissionInputPort;
  readonly payloads: AndroidRawNotificationHashPort;
  readonly clock: { readonly now: () => string };
  readonly registry?: readonly AndroidPaymentSourceRegistryEntry[];
  readonly configurationPrefetch?: CaptureConfigurationPrefetchPort;
  readonly exchangeRates?: PaymentExchangeRatePort;
  readonly saveAndroidBalance?: (
    actor: SubmitAndroidRawNotificationCommand["actor"], observationId: string, postedAt: string, balanceInWon: number,
  ) => Promise<void>;
}

function terminalIgnored(observationId: string): CaptureSubmissionOutcome {
  return {
    kind: "success",
    value: { observationId, completion: "terminal" },
  };
}

function seoulParts(instant: string): {
  readonly localDate: string;
  readonly localTime: string;
} {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(instant));
  const value = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? "";
  return {
    localDate: `${value("year")}-${value("month")}-${value("day")}`,
    localTime: `${value("hour")}:${value("minute")}`,
  };
}

function branchId(observationId: string): string {
  return `branch.${observationId.replace(/^observation\./u, "")}.payment`;
}

export async function convertForeignPayment(
  foreign: Pick<ForeignPayment, "currency" | "amount"> & { readonly occurredLocalDate: string },
  exchangeRates: PaymentExchangeRatePort | undefined,
): Promise<{ amountInWon: number; foreignPayment: ForeignPayment } | undefined> {
  const rate = await exchangeRates?.getRateInWon(foreign.currency, foreign.occurredLocalDate).catch(() => undefined);
  if (rate === undefined || rate.rateDate > foreign.occurredLocalDate) return undefined;
  const foreignPayment = readForeignPayment({ ...rate, currency: foreign.currency, amount: foreign.amount });
  if (!foreignPayment) return undefined;
  const won = foreign.amount * rate.rateInWon;
  // 0.29달러 × 1,450원이 부동소수점 오차로 420.49999999999994원이 되는 경계를 보정합니다.
  const amountInWon = Math.round(won + won * Number.EPSILON);
  if (!Number.isSafeInteger(amountInWon) || amountInWon <= 0 || amountInWon > 2_147_483_647) return undefined;
  return { amountInWon, foreignPayment };
}

function acceptsCurrency(
  source: AndroidPaymentSourceRegistryEntry,
  value: string | undefined,
): value is AndroidPaymentSourceRegistryEntry["localCurrencyType"] {
  if (value === undefined) return true;
  // 문자와 카톡은 서버가 원문을 파싱한 경우에만 여러 지역의 결제 수단을 허용합니다.
  return source.parserId === "sms-card-message-parser" || source.parserId === KAKAO_TALK_FINANCIAL_SOURCE.parserId
    ? value === "gyeonggi" || value === "daejeon" || value === "sejong"
    : value === source.localCurrencyType;
}

function cityGasPayment(
  input: AndroidRawNotificationInput,
): { payment: CapturePaymentObservation; memo: string } | undefined {
  const result = parseCityGasNotification({ packageName: input.packageName, ...input.notification });
  if (result === undefined) return undefined;
  const received = seoulParts(input.notification.postedAt);
  return {
    memo: result.memoPolicy === "BillingTitle"
      ? `${result.billingMonth.slice(0, 4)}년 ${Number(result.billingMonth.slice(5))}월 도시가스요금 청구서`
      : "",
    payment: {
    branchId: branchId(input.observationId),
    observationType: "approval",
    amountInWon: result.amountInWon,
    occurredLocalDate: result.accountingDate,
    occurredLocalTime: received.localTime,
    zoneId: "Asia/Seoul",
    merchantEvidence: {
      rawCandidate: `${Number(result.billingMonth.slice(5))}월 도시가스요금`,
    },
    dueDate: result.accountingDate,
    },
  };
}

interface ParsedAndroidCapture {
  readonly envelope: CaptureEnvelopeInput;
  readonly approvalAmountInWon?: number;
  readonly paymentKind?: "card" | "bill";
  readonly parsedMemo?: string;
}

function parsedEnvelope(
  input: AndroidRawNotificationInput,
  source: AndroidPaymentSourceRegistryEntry,
  result: AndroidProviderParseResult,
  payloads: AndroidRawNotificationHashPort,
): ParsedAndroidCapture | undefined {
  // 다목적 Kakao source도 등록된 전용 parser 하나만 실행합니다. 그 parser가
  // 완전한 카드 블록을 찾지 못한 경우에만 같은 source의 도시가스 정책을 봅니다.
  if (result.kind === "Parsed") {
    const parsedCurrency = result.payment?.localCurrencyType;
    if (!acceptsCurrency(source, parsedCurrency)) return undefined;

    const payment = result.payment;
    const paymentObservation =
      payment === undefined ||
      payment.amountInWon <= 0 ||
      payment.merchant.trim() === "" ||
      payment.cardCompany.trim() === ""
        ? undefined
        : {
            branchId: branchId(input.observationId),
            observationType: payment.type,
            amountInWon: payment.amountInWon,
            occurredLocalDate: payment.occurredLocalDate,
            occurredLocalTime: payment.occurredLocalTime,
            zoneId: "Asia/Seoul" as const,
            merchantEvidence: { rawCandidate: payment.merchant.trim() },
            cardEvidence: {
              companyLabel: payment.cardCompany.trim(),
              ...(payment.maskedCardToken === undefined ||
              payment.maskedCardToken.trim() === ""
                ? {}
                : { maskedToken: payment.maskedCardToken.trim() }),
            },
            ...(parsedCurrency === undefined
              ? {}
              : { localCurrencyType: parsedCurrency }),
          };
    if (paymentObservation !== undefined) {
      return {
        envelope: {
          contractVersion: "capture-envelope.v1",
          observationId: input.observationId,
          originChannel: "android-notification",
          sourceEvidence: {
            kind: "android-registered-package",
            sourceType: source.sourceType,
            packageName: source.packageName,
            registryVersion: source.registryVersion,
          },
          observedAt: input.notification.postedAt,
          parser: {
            parserId: source.parserId,
            parserVersion: source.parserVersion,
          },
          rawPayloadHash: payloads.hash(input),
          paymentObservation,
        },
        ...(!source.supportsCityGasBill
          ? {}
          : { paymentKind: "card" as const }),
        ...(paymentObservation.observationType !== "approval" || payment?.approvalAmountInWon === undefined
          ? {}
          : { approvalAmountInWon: payment.approvalAmountInWon }),
      };
    }
  }

  if (!source.supportsCityGasBill) return undefined;
  const bill = cityGasPayment(input);
  if (bill === undefined) return undefined;
  return {
    paymentKind: "bill",
    parsedMemo: bill.memo,
    envelope: {
      contractVersion: "capture-envelope.v1",
      observationId: input.observationId,
      originChannel: "android-notification",
      sourceEvidence: {
        kind: "android-registered-package",
        sourceType: source.sourceType,
        packageName: source.packageName,
        registryVersion: source.registryVersion,
      },
      observedAt: input.notification.postedAt,
      parser: {
        parserId: source.parserId,
        parserVersion: source.parserVersion,
      },
      rawPayloadHash: payloads.hash(input),
      paymentObservation: bill.payment,
    },
  };
}

class DefaultAndroidRawNotificationSubmissionApplication
  implements AndroidRawNotificationSubmissionInputPort
{
  private readonly registry: readonly AndroidPaymentSourceRegistryEntry[];

  constructor(
    private readonly dependencies: AndroidRawNotificationSubmissionDependencies,
  ) {
    this.registry =
      dependencies.registry ?? ANDROID_PAYMENT_SOURCE_REGISTRY;
  }

  async submit(
    command: SubmitAndroidRawNotificationCommand,
  ): Promise<CaptureSubmissionOutcome> {
    const source = resolveActivePaymentSource(command.input.packageName, this.registry);
    if (source === undefined) {
      return terminalIgnored(command.input.observationId);
    }
    let result = this.dependencies.parser.parse({
      source: { packageName: source.packageName, parserId: source.parserId },
      notification: command.input.notification,
      clockNow: this.dependencies.clock.now(),
    });
    let foreignPayment: ForeignPayment | undefined;
    if (result.kind === "Parsed" && result.foreignCurrencyPayment !== undefined) {
      const foreign = result.foreignCurrencyPayment;
      const converted = await convertForeignPayment(foreign, this.dependencies.exchangeRates);
      if (converted === undefined) {
        return { kind: "success", value: { observationId: command.input.observationId,
          completion: "partial-retryable", transactionResult: { kind: "retryableFailure", code: "EXCHANGE_RATE_UNAVAILABLE" } } };
      }
      foreignPayment = converted.foreignPayment;
      const { currency: _currency, amount: _amount, ...payment } = foreign;
      result = { kind: "Parsed", payment: { ...payment, amountInWon: converted.amountInWon } };
    }
    const parsed = parsedEnvelope(
      command.input,
      source,
      result,
      this.dependencies.payloads,
    );
    const currency = parsed?.envelope.paymentObservation?.localCurrencyType;
    const balanceNotice = result.kind === "Ignored" && result.notice?.kind === "information"
      && result.notice.reason === "local-currency";
    const sourceText = (currency || balanceNotice) && buildNotificationEnvelope({
      ...command.input.notification, packageName: command.input.packageName,
    });
    const text = sourceText && sourceText.kind === "Built" ? sourceText.envelope.parseText : undefined;
    const suffix = currency && text ? v1ReceiptSuffix(text, currency) : undefined;
    const { actor, input } = command;
    const outcome = parsed
      ? await this.submitPayment(command, parsed, suffix, foreignPayment)
      : terminalIgnored(input.observationId);
    // 거래 중복이나 잔액 전용 안내도 실제 지갑의 최신 잔액일 수 있습니다.
    // 구형 봉투나 단축어는 이 원문 접수 경로를 이용하지 않습니다.
    if (outcome.kind === "success" && source.localCurrencyType === "gyeonggi" && text
        && this.dependencies.saveAndroidBalance && !isPaymentPromotion(text)) {
      const balance = androidGyeonggiBalance(source.packageName, text);
      if (balance !== undefined) {
        await this.dependencies.saveAndroidBalance(actor, input.observationId, input.notification.postedAt, balance);
      }
    }
    return outcome;
  }

  private submitPayment(
    command: SubmitAndroidRawNotificationCommand, parsed: ParsedAndroidCapture,
    suffix: string | undefined, foreignPayment: ForeignPayment | undefined,
  ) {
    if (
      parsed.envelope.paymentObservation !== undefined &&
      command.actor.householdId !== undefined &&
      command.actor.actingMemberId !== undefined
    ) {
      this.dependencies.configurationPrefetch?.prefetch({
        householdId: command.actor.householdId,
        actingMemberId: command.actor.actingMemberId,
      });
    }
    return this.dependencies.submissions.submit({
      ...(suffix ? { v1ReceiptSuffix: suffix } : {}),
      actor: command.actor,
      rootIdempotencyKey: command.input.observationId,
      envelope: parsed.envelope,
      verifiedRawPayloadHash: parsed.envelope.rawPayloadHash,
      ...(foreignPayment === undefined ? {} : { foreignPayment }),
      ...(parsed.approvalAmountInWon === undefined
        ? {}
        : { approvalAmountInWon: parsed.approvalAmountInWon }),
      ...(parsed.paymentKind === undefined
        ? {}
        : { paymentKind: parsed.paymentKind }),
      ...(parsed.parsedMemo === undefined ? {} : { parsedMemo: parsed.parsedMemo }),
    });
  }
}

export function createAndroidRawNotificationSubmissionApplication(
  dependencies: AndroidRawNotificationSubmissionDependencies,
): AndroidRawNotificationSubmissionInputPort {
  return new DefaultAndroidRawNotificationSubmissionApplication(dependencies);
}
