import { parseCityGasBill } from "./domain/policies/parseCityGasBill";
import type { CityGasParserInputPort } from "./application/ports/in/cityGasParserInputPort";
import { createAndroidProviderParserApplication } from "./application/androidProviderParserApplication";
import type { AndroidProviderParserInputPort } from "./application/ports/in/androidProviderParserInputPort";
import { resolvePaymentOccurrenceYear } from "../intake/public";
import {
  hanaCardProviderParser,
  kbCardProviderParser,
  lotteCardProviderParser,
  nhPayProviderParser,
  samsungCardProviderParser,
} from "./domain/parsers/cardProviderParsers";

// 패키지나 발신 앱을 가정하지 않고 카드사 본문만 해석합니다.
export const cardNotificationParsers = {
  hana: hanaCardProviderParser.parse,
  kb: kbCardProviderParser.parse,
  samsung: samsungCardProviderParser.parse,
  nh: nhPayProviderParser.parse,
  lotte: lotteCardProviderParser.parse,
} as const;

export { bodyLines as cardNotificationLines } from "./domain/parsers/providerParsingSupport";
export { hasHanaCardHeader } from "./domain/parsers/cards/hanaCard";
export { kakaoMessageBlocks } from "./domain/parsers/kakaoTalkFinancialMessageProviderParser";
export { containsSensitiveNotificationContent } from "./domain/policies/containsSensitiveNotificationContent";

export {
  createAndroidRawNotificationSubmissionApplication,
  type AndroidRawNotificationSubmissionDependencies,
} from "./application/androidRawNotificationSubmissionApplication";

export type {
  CityGasNotificationInput,
  CityGasParseResult,
} from "./domain/model/cityGasBill";

export type {
  CityGasParserInputPort,
} from "./application/ports/in/cityGasParserInputPort";

export function createCityGasParser(): CityGasParserInputPort {
  return { parse: parseCityGasBill };
}

export type {
  AndroidProviderParseResult,
  AndroidProviderSource,
  AndroidRawNotification,
  ParsedPaymentGolden,
  ParseAndroidProviderNotificationInput,
} from "./domain/model/androidProviderParser";

export type { AndroidProviderParserInputPort } from "./application/ports/in/androidProviderParserInputPort";

export type {
  AndroidRawNotificationInput,
  AndroidRawNotificationSubmissionInputPort,
  SubmitAndroidRawNotificationCommand,
} from "./application/ports/in/androidRawNotificationSubmissionInputPort";

export function createAndroidProviderParser(): AndroidProviderParserInputPort {
  return createAndroidProviderParserApplication({
    resolveOccurrenceYear: resolvePaymentOccurrenceYear,
  });
}

export type {
  CaptureBalanceBranch,
  CaptureBalanceBranchResult,
  CaptureBranchEnvelope,
  CaptureBranchSubmissionInputPort,
  CaptureBranchSubmissionOutcome,
  CaptureBranchSubmissionResult,
  CaptureQuickEditSnapshot,
  CaptureTransactionBranch,
  CaptureTransactionBranchResult,
} from "./application/ports/in/captureBranchSubmissionInputPort";

export type {
  CaptureApprovalActor,
  CaptureAuthorizationInputPort,
  CaptureAuthorizationResult,
  SubmitCaptureApprovalInput,
} from "./application/ports/in/captureAuthorizationInputPort";

export type {
  CaptureBalanceObservation,
  CaptureEnvelopeInput,
  CaptureOriginChannel,
  CapturePaymentObservation,
  CaptureSourceEvidence,
  CaptureSubmissionCommand,
  CaptureSubmissionInputPort,
  CaptureSubmissionOutcome,
  CaptureSubmissionResult,
  CaptureSubmittedBalanceResult,
  CaptureSubmittedTransactionResult,
} from "./application/ports/in/captureSubmissionInputPort";
