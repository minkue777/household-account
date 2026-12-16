import type { PaymentSourceRegistryEntry } from "./paymentSourceRegistry";

export interface AndroidPaymentSourceRegistryEntry
  extends PaymentSourceRegistryEntry {
  readonly localCurrencyType?: "gyeonggi" | "daejeon" | "sejong";
  readonly supportsCityGasBill: boolean;
}

const ACTIVE = "active" as const;
const VERSION = "source-registry.v1";
export const BANK_NOTICE_PACKAGES = ["com.kakaobank.channel", "com.kbankwith.smartbank", "com.shinhan.sbanking"];

function entry(
  packageName: string,
  sourceType: string,
  parserId: string,
  parserVersion: string,
  options: {
    readonly localCurrencyType?: "gyeonggi" | "daejeon" | "sejong";
    readonly supportsCityGasBill?: boolean;
  } = {},
): AndroidPaymentSourceRegistryEntry {
  return {
    packageName,
    sourceType,
    registryVersion: VERSION,
    sourceState: ACTIVE,
    parserId,
    parserVersion,
    parserState: ACTIVE,
    ...(options.localCurrencyType === undefined
      ? {}
      : { localCurrencyType: options.localCurrencyType }),
    supportsCityGasBill: options.supportsCityGasBill === true,
  };
}

export const ANDROID_PAYMENT_SOURCE_REGISTRY: readonly AndroidPaymentSourceRegistryEntry[] =
  Object.freeze([
    // 은행 앱은 분류 전용입니다. 기기에서 수집할 앱 목록은 변경하지 않습니다.
    ...BANK_NOTICE_PACKAGES.map(name => entry(name, "bank-notice", "bank-notice-parser", "1.0.0")),
    entry("com.kbcard.cxh.appcard", "kb-card", "kb-card-parser", "2.0.0"),
    entry("com.kbcard.kbkookmincard", "kb-card", "kb-card-parser", "2.0.0"),
    entry("nh.smart.nhallonepay", "nh-card", "nh-pay-parser", "1.0.0"),
    entry("com.naverfin.payapp", "naver-pay", "naver-pay-parser", "1.0.0"),
    entry("viva.republica.toss", "toss-bank", "toss-bank-parser", "1.0.0"),
    entry("com.kakaopay.app", "kakao-pay", "kakao-pay-parser", "1.0.0"),
    entry("com.komsco.kpay", "digital-onnuri", "digital-onnuri-parser", "1.1.0"),
    entry("kvp.jjy.MispAndroid320", "paybooc-isp", "paybooc-isp-parser", "1.0.0"),
    entry(
      "com.google.android.apps.messaging",
      "sms-card-message",
      "sms-card-message-parser",
      "1.3.0",
    ),
    entry(
      "com.samsung.android.messaging",
      "sms-card-message",
      "sms-card-message-parser",
      "1.3.0",
    ),
    entry(
      "com.android.mms",
      "sms-card-message",
      "sms-card-message-parser",
      "1.3.0",
    ),
    entry(
      "com.samsung.android.spay",
      "samsung-card",
      "samsung-card-parser",
      "1.2.0",
    ),
    entry(
      "kr.co.samsungcard.mpocket",
      "samsung-card",
      "samsung-card-parser",
      "1.2.0",
    ),
    entry("com.lcacApp", "lotte-card", "lotte-card-parser", "1.0.0"),
    entry("com.hanaskcard.paycla", "hana-card", "hana-card-parser", "1.0.0"),
    entry(
      "com.mobiletoong.gpay",
      "gyeonggi-local-currency",
      "gyeonggi-local-currency-parser",
      "1.1.0",
      { localCurrencyType: "gyeonggi" },
    ),
    entry(
      "com.coocon.chakwallet",
      "gyeonggi-local-currency",
      "gyeonggi-local-currency-parser",
      "1.1.0",
      { localCurrencyType: "gyeonggi" },
    ),
    entry(
      "gov.gyeonggi.ggcard",
      "gyeonggi-local-currency",
      "gyeonggi-local-currency-parser",
      "1.1.0",
      { localCurrencyType: "gyeonggi" },
    ),
    entry(
      "kr.co.nmcs.daejeonpay",
      "daejeon-local-currency",
      "daejeon-local-currency-parser",
      "1.0.0",
      { localCurrencyType: "daejeon" },
    ),
    entry(
      "gov.sejong.yeominpay",
      "sejong-local-currency",
      "sejong-local-currency-parser",
      "1.0.0",
      { localCurrencyType: "sejong" },
    ),
    entry(
      "com.kakao.talk",
      "kakao-talk-financial-message",
      "kakao-talk-financial-message-parser",
      "1.1.0",
      { supportsCityGasBill: true },
    ),
  ]);

export function resolveActivePaymentSource(
  packageName: string,
  registry: readonly AndroidPaymentSourceRegistryEntry[] = ANDROID_PAYMENT_SOURCE_REGISTRY,
): AndroidPaymentSourceRegistryEntry | undefined {
  const matches = registry.filter(
    (candidate) =>
      candidate.packageName === packageName &&
      candidate.sourceState === "active" &&
      candidate.parserState === "active",
  );
  return matches.length === 1 ? matches[0] : undefined;
}
