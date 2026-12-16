import type { ProviderParserDefinition } from "./providerParsingSupport";
import { parseKb } from "./cards/kbCard";
import { parseNh } from "./cards/nhPay";
import { parsePaybooc } from "./cards/paybooc";
import { parseSamsung } from "./cards/samsungCard";
import { parseLotte } from "./cards/lotteCard";
import { parseHanaPay } from "./cards/hanaCard";

export const hanaCardProviderParser: ProviderParserDefinition = {
  parserId: "hana-card-parser",
  supportedPackages: ["com.hanaskcard.paycla"],
  parse: parseHanaPay,
};

export const kbCardProviderParser: ProviderParserDefinition = {
  parserId: "kb-card-parser",
  supportedPackages: ["com.kbcard.cxh.appcard", "com.kbcard.kbkookmincard"],
  parse: parseKb,
};

export const nhPayProviderParser: ProviderParserDefinition = {
  parserId: "nh-pay-parser",
  supportedPackages: ["nh.smart.nhallonepay"],
  parse: parseNh,
};

export const payboocProviderParser: ProviderParserDefinition = {
  parserId: "paybooc-isp-parser",
  supportedPackages: ["kvp.jjy.MispAndroid320"],
  parse: parsePaybooc,
};

export const samsungCardProviderParser: ProviderParserDefinition = {
  parserId: "samsung-card-parser",
  supportedPackages: ["com.samsung.android.spay", "kr.co.samsungcard.mpocket"],
  parse: parseSamsung,
};

export const lotteCardProviderParser: ProviderParserDefinition = {
  parserId: "lotte-card-parser",
  supportedPackages: ["com.lcacApp"],
  parse: parseLotte,
};
