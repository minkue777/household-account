import { DEFAULT_HOME_SUMMARY_CONFIG, type HomeSummaryCardKey, type HomeSummaryConfig } from '@/types/household';

function cardKey(value: unknown): HomeSummaryCardKey | undefined {
  switch (value) {
    case 'MONTHLY_EXPENSE': case 'monthlySpent': return 'monthlySpent';
    case 'MONTHLY_REMAINING_BUDGET': case 'monthlyRemainingBudget': return 'monthlyRemainingBudget';
    case 'YEARLY_EXPENSE': case 'yearlySpent': return 'yearlySpent';
  }
}

function retired(value: unknown) {
  return value === 'LOCAL_CURRENCY_BALANCE' || value === 'localCurrencyBalance';
}

export function resolveHomeSummaryConfig(value: unknown, fallback = DEFAULT_HOME_SUMMARY_CONFIG): HomeSummaryConfig {
  if (!value || typeof value !== 'object') return fallback;
  const config = value as Record<string, unknown>;
  const left = config.leftCard ?? config.left;
  const right = config.rightCard ?? config.right;
  if (retired(left) || retired(right)) return DEFAULT_HOME_SUMMARY_CONFIG;
  return { leftCard: cardKey(left) ?? fallback.leftCard, rightCard: cardKey(right) ?? fallback.rightCard };
}
