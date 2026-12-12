import { createMerchantRuleMutation, unchangedMerchantRules, updateMerchantRuleMutation } from "./merchantRuleMutation";
import type { MerchantRuleCommandState } from "./ports/in/merchantRuleCommandInputPort";
import { rememberedExactRuleId } from "../domain/policies/rememberMerchantRule";
import { normalizeMerchantText } from "../domain/value-objects/merchantKeyword";

/** Save the chosen category in the same transaction as the expense edit. */
export function rememberExistingTransactionMutation(input: {
  current: MerchantRuleCommandState;
  householdId: string;
  memberId: string;
  originalMerchant: string;
  categoryId: string;
}) {
  const keyword = normalizeMerchantText(input.originalMerchant);
  const actor = { householdId: input.householdId, memberId: input.memberId, capability: "paymentConfiguration:manage" } as const;
  const existing = input.current.rules.find((rule) => rule.householdId === input.householdId && rule.matchType === "exact" && rule.normalizedKeywords.includes(keyword));
  if (existing !== undefined) {
    if (existing.active && existing.mapping.categoryId === input.categoryId) {
      return unchangedMerchantRules(input.current, { kind: "Updated", rule: existing });
    }
    return updateMerchantRuleMutation(input.current, input.householdId, {
      actor,
      ruleId: existing.ruleId,
      expectedVersion: existing.version,
      keyword: existing.keyword,
      matchType: "exact",
      active: true,
      mapping: { ...existing.mapping, categoryId: input.categoryId },
    });
  }
  return createMerchantRuleMutation(input.current, input.householdId, {
    actor,
    ruleId: rememberedExactRuleId(input.householdId, keyword),
    keyword,
    matchType: "exact",
    active: true,
    mapping: { categoryId: input.categoryId },
  });
}
