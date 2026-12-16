import { ignoredParseFailure, type ProviderParserDefinition } from "./providerParsingSupport";
import { parsePaymentMessage } from "./paymentMessageParser";

export const smsBillProviderParser: ProviderParserDefinition = {
  parserId: "sms-card-message-parser",
  supportedPackages: [
    "com.google.android.apps.messaging",
    "com.samsung.android.messaging",
    "com.android.mms",
  ],
  parse(context) {
    const sender = context.title.replace(/[\p{Cf}\s()-]/gu, "");
    if (/^(?:0|\+82)1[016789]\d{7,8}$/u.test(sender)) {
      return ignoredParseFailure("PERSONAL_SENDER");
    }
    return parsePaymentMessage(context);
  },
};
