export function rememberedExactRuleId(
  householdId: string,
  normalizedKeyword: string,
): string {
  const canonical = `${householdId}:${normalizedKeyword}`;
  let hash = 2_166_136_261;
  for (const character of canonical) {
    hash ^= character.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16_777_619);
  }
  return `merchant-rule-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}
