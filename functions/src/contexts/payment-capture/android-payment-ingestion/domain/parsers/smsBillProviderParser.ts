import type { ProviderParserDefinition } from "./providerParsingSupport";
import { parsePaymentMessage } from "./paymentMessageParser";

export const smsBillProviderParser: ProviderParserDefinition = {
  parserId: "sms-card-message-parser",
  supportedPackages: [
    "com.google.android.apps.messaging",
    "com.samsung.android.messaging",
    "com.android.mms",
  ],
  parse: parsePaymentMessage,
};
