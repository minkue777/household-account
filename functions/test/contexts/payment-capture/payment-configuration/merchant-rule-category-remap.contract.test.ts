import { describe, expect, it } from "vitest";
import { remapMerchantRulePage } from "../../../../src/contexts/payment-capture/configuration/application/merchantRuleCategoryRemapApplication";
import type { RemappableMerchantRule } from "../../../../src/contexts/payment-capture/configuration/application/ports/in/merchantRuleCategoryRemapInputPort";

function rule(
  ruleId: string,
  overrides: Partial<RemappableMerchantRule> = {},
): RemappableMerchantRule {
  return {
    ruleId,
    householdId: "household-a",
    keyword: `keyword-${ruleId}`,
    matchType: "contains",
    priority: Number(ruleId.replace(/\D/g, "")) || 1,
    active: true,
    mapping: {
      merchant: `merchant-${ruleId}`,
      categoryId: "category-old",
      memo: `memo-${ruleId}`,
    },
    version: 1,
    ...overrides,
  };
}

const input = {
  householdId: "household-a", archivedCategoryId: "category-old",
  defaultCategoryId: "category-default", processId: "archive-category-old",
  cursor: null, limit: 1,
};

describe("[T-CAT-004][MER-007] 가맹점 규칙 카테고리 이전", () => {
  it("대소문자가 섞인 ID도 다음 페이지에서 빠지거나 두 번 변경되지 않는다", () => {
    const first = remapMerchantRulePage([rule("a1"), rule("Z2", { active: false })], input);
    const second = remapMerchantRulePage(first.rules, { ...input, cursor: first.result.nextCursor });
    expect(second.result.completed).toBe(true);
    for (const item of second.rules) {
      expect(item.mapping.categoryId).toBe(input.defaultCategoryId);
      expect(item.version).toBe(2);
    }
  });

  it("ruleId 순서로 활성·비활성 규칙을 나눠 이전하고 나머지 필드와 다른 가구는 보존한다", () => {
    const second = rule("rule-2", { active: false });
    const first = rule("rule-1");
    const other = rule("rule-1", { householdId: "household-b" });
    const already = rule("done", { mapping: { categoryId: "category-default" } });
    const unmapped = rule("unmapped", { mapping: { memo: "keep" } });
    const different = rule("different", { mapping: { categoryId: "category-other" } });
    const original = [second, first, other, already, unmapped, different];
    const page = remapMerchantRulePage(original, input);
    expect(page.result).toEqual({ kind: "PageApplied", processId: input.processId, cursor: null,
      changedCount: 1, nextCursor: "rule-1", completed: false });
    const movedFirst = { ...first, mapping: { ...first.mapping, categoryId: "category-default" }, version: 2 };
    expect(page.rules).toEqual([second, movedFirst, other, already, unmapped, different]);
    const last = remapMerchantRulePage(page.rules, { ...input, cursor: page.result.nextCursor });
    expect(last.result).toEqual({ kind: "PageApplied", processId: input.processId, cursor: "rule-1",
      changedCount: 1, nextCursor: null, completed: true });
    expect(last.rules).toEqual([
      { ...second, mapping: { ...second.mapping, categoryId: "category-default" }, version: 2 },
      movedFirst, other, already, unmapped, different,
    ]);
    const empty = remapMerchantRulePage(last.rules, input);
    expect(empty.result).toMatchObject({ changedCount: 0, nextCursor: null, completed: true });
    expect(empty.rules).toEqual(last.rules);
  });
});
