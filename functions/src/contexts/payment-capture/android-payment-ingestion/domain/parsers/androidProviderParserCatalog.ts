import type { ProviderParserDefinition } from "./providerParsingSupport";
import { PAYMENT_PROVIDERS } from "./paymentMessageParser";
import { hanaCardProviderParser } from "./cardProviderParsers";
import { kakaoTalkFinancialMessageProviderParser } from "./kakaoTalkFinancialMessageProviderParser";
import { smsBillProviderParser } from "./smsBillProviderParser";

const PROVIDER_PARSERS: readonly ProviderParserDefinition[] = [
  ...PAYMENT_PROVIDERS,
  hanaCardProviderParser,
  kakaoTalkFinancialMessageProviderParser,
  smsBillProviderParser,
];

export function findAndroidProviderParser(
  parserId: string,
): ProviderParserDefinition | undefined {
  return PROVIDER_PARSERS.find((parser) => parser.parserId === parserId);
}
