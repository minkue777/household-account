import {
  normalizedMerchantKeywordTokens,
  normalizeMerchantText,
} from "../value-objects/merchantKeyword";
import type { MerchantMatchType } from "../model/merchantRuleSet";

export type { MerchantMatchType } from "../model/merchantRuleSet";

export interface MerchantRuleCandidate {
  ruleId: string;
  keyword: string;
  matchType: MerchantMatchType;
  priority?: number;
  active: boolean;
  mapping: {
    merchant?: string;
    categoryId?: string;
    memo?: string;
  };
}

export type MerchantMappingField<TName extends string> =
  | { kind: "preserve" }
  | ({ kind: "replace" } & Record<TName, string>);

export interface MerchantMappingDecision {
  merchant: MerchantMappingField<"value">;
  category: MerchantMappingField<"categoryId">;
  memo: MerchantMappingField<"value">;
}

export type MerchantRuleSelectionResult =
  | {
      kind: "matched";
      ruleId: string;
      mapping: MerchantMappingDecision;
    }
  | { kind: "unmatched" }
  | { kind: "contractFailure"; code: "MERCHANT_RULE_CONFLICT" };

const MATCH_TYPE_ORDER: Record<MerchantMatchType, number> = {
  exact: 0,
  startsWith: 1,
  endsWith: 2,
  contains: 3,
};

function precedes(rule: MerchantRuleCandidate, selected: MerchantRuleCandidate): boolean {
  return rule.matchType === selected.matchType
    ? (rule.priority ?? 0) > (selected.priority ?? 0)
    : MATCH_TYPE_ORDER[rule.matchType] < MATCH_TYPE_ORDER[selected.matchType];
}

function matches(
  merchant: string,
  matchType: MerchantMatchType,
  token: string,
): boolean {
  switch (matchType) {
    case "exact":
      return merchant === token;
    case "startsWith":
      return merchant.startsWith(token);
    case "endsWith":
      return merchant.endsWith(token);
    case "contains":
      return merchant.includes(token);
  }
}

function replacement<TName extends string>(
  name: TName,
  value: string | undefined,
): MerchantMappingField<TName> {
  return value === undefined || value.trim() === ""
    ? { kind: "preserve" }
    : ({ kind: "replace", [name]: value } as {
        kind: "replace";
      } & Record<TName, string>);
}

export function selectMerchantRule(input: {
  merchant: string;
  memo: string;
  rules: readonly MerchantRuleCandidate[];
}): MerchantRuleSelectionResult {
  const merchant = normalizeMerchantText(input.merchant);
  const claims = new Map<string, string>();
  const conflict = { kind: "contractFailure", code: "MERCHANT_RULE_CONFLICT" } as const;
  let selected: MerchantRuleCandidate | undefined;

  for (const rule of input.rules) {
    const tokens = normalizedMerchantKeywordTokens(rule.keyword);
    if (tokens.includes("")) return conflict;
    if (rule.matchType !== "exact" &&
        (!Number.isSafeInteger(rule.priority) || (rule.priority ?? 0) <= 0)) return conflict;

    // 비활성 규칙도 키워드 또는 순위를 점유하므로 일치 여부와 별개로 확인합니다.
    const keys = rule.matchType === "exact" ? tokens : [rule.priority];
    for (const key of keys) {
      const claim = `${rule.matchType}:${key}`;
      const owner = claims.get(claim);
      if (owner !== undefined && owner !== rule.ruleId) return conflict;
      claims.set(claim, rule.ruleId);
    }

    if (!rule.active || (selected !== undefined && !precedes(rule, selected))) continue;
    if (tokens.some((token) => matches(merchant, rule.matchType, token))) selected = rule;
  }

  if (selected === undefined) return { kind: "unmatched" };

  return {
    kind: "matched",
    ruleId: selected.ruleId,
    mapping: {
      merchant: replacement("value", selected.mapping.merchant),
      category: replacement("categoryId", selected.mapping.categoryId),
      memo: replacement("value", selected.mapping.memo),
    },
  };
}
