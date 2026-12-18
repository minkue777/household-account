export const HOME_CARD_TYPES = [
  "MONTHLY_REMAINING_BUDGET",
  "MONTHLY_EXPENSE",
  "YEARLY_EXPENSE",
] as const;

export type HomeCardType = (typeof HOME_CARD_TYPES)[number];

export const WEB_HOME_CARD_TYPE: ReadonlyMap<string, HomeCardType> = new Map([
  ["monthlyRemainingBudget", "MONTHLY_REMAINING_BUDGET"],
  ["monthlySpent", "MONTHLY_EXPENSE"],
  ["yearlySpent", "YEARLY_EXPENSE"],
]);

export function isHomeCardType(value: unknown): value is HomeCardType {
  return typeof value === "string" && HOME_CARD_TYPES.includes(value as HomeCardType);
}

export const DEFAULT_HOME_CONFIGURATION = {
  left: "MONTHLY_EXPENSE",
  right: "MONTHLY_REMAINING_BUDGET",
} as const;

function canonicalCard(value: unknown) {
  if (isHomeCardType(value)) return value;
  return typeof value === "string" ? WEB_HOME_CARD_TYPE.get(value) : undefined;
}

export function homeCards(left: unknown, right: unknown) {
  const retired = (value: unknown) => value === "localCurrencyBalance" || value === "LOCAL_CURRENCY_BALANCE";
  if (retired(left) || retired(right)) return DEFAULT_HOME_CONFIGURATION;
  return {
    left: canonicalCard(left) ?? DEFAULT_HOME_CONFIGURATION.left,
    right: canonicalCard(right) ?? DEFAULT_HOME_CONFIGURATION.right,
  };
}
