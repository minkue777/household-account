import type {
  AndroidProviderParseResult,
  ParseAndroidProviderNotificationInput,
} from "../domain/model/androidProviderParser";
import { findAndroidProviderParser } from "../domain/parsers/androidProviderParserCatalog";
import { BANK_NOTICE_PACKAGES } from "../domain/model/defaultPaymentSourceRegistry";
import { classifyFinancialNotice } from "../domain/parsers/financialNotice";
import type { PaymentOccurrenceYearResolver } from "../domain/parsers/providerParsingSupport";
import { buildNotificationEnvelope } from "../domain/policies/buildNotificationEnvelope";
import type { AndroidProviderParserInputPort } from "./ports/in/androidProviderParserInputPort";

export interface AndroidProviderParserDependencies {
  readonly resolveOccurrenceYear: PaymentOccurrenceYearResolver;
}

class DefaultAndroidProviderParserApplication
  implements AndroidProviderParserInputPort
{
  constructor(private readonly dependencies: AndroidProviderParserDependencies) {}

  parse(
    input: ParseAndroidProviderNotificationInput,
  ): AndroidProviderParseResult {
    const parser = findAndroidProviderParser(input.source.parserId);
    if (!parser && input.source.parserId !== "bank-notice-parser") {
      return { kind: "Ignored", code: "UNSUPPORTED_PARSER" };
    }
    const packages = parser?.supportedPackages ?? BANK_NOTICE_PACKAGES;
    if (!packages.includes(input.source.packageName)) {
      return { kind: "Ignored", code: "UNSUPPORTED_SOURCE" };
    }

    const envelope = buildNotificationEnvelope({
      packageName: input.source.packageName,
      postedAt: input.notification.postedAt ?? "",
      title: input.notification.title,
      text: input.notification.text,
      bigText: input.notification.bigText,
      textLines: input.notification.textLines,
    });
    if (envelope.kind === "Ignored") return envelope;

    const context = {
      title: input.notification.title?.trim() ?? "",
      body: envelope.envelope.parseText,
      notification: input.notification,
      postedAt: input.notification.postedAt,
      clockNow: input.clockNow,
      resolveOccurrenceYear: this.dependencies.resolveOccurrenceYear,
    };
    const payment = parser?.parse(context);
    if (payment?.kind === "Parsed") return payment;
    const notice = classifyFinancialNotice(context, input.source.packageName);
    if (notice) return { kind: "Ignored", code: "FINANCIAL_NOTICE", notice };
    return payment ?? { kind: "Ignored", code: "UNRECOGNIZED_BANK_NOTICE" };
  }
}

export function createAndroidProviderParserApplication(
  dependencies: AndroidProviderParserDependencies,
): AndroidProviderParserInputPort {
  return new DefaultAndroidProviderParserApplication(dependencies);
}
