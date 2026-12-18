// 가구 멤버
export interface HouseholdMember {
  id: string;
  name: string;
  aggregateVersion: number;
}

export type HomeSummaryCardKey =
  | 'localCurrencyBalance'
  | 'monthlyRemainingBudget'
  | 'monthlySpent'
  | 'yearlySpent';

export interface HomeSummaryConfig {
  leftCard: HomeSummaryCardKey;
  rightCard: HomeSummaryCardKey;
}

export const DEFAULT_HOME_SUMMARY_CONFIG: HomeSummaryConfig = {
  leftCard: 'monthlySpent',
  rightCard: 'monthlyRemainingBudget',
};

export interface Household {
  id: string;
  name: string;
  createdAt: Date;
  protectedHome?: boolean;
  devicePilot?: { keyId: string | null };
  defaultCategoryKey?: string;
  categoryCatalogVersion?: number;
  initializationStatus?: 'pending' | 'failed' | 'completed';
  homeSummaryConfig?: HomeSummaryConfig;
  homeSummaryConfigVersion?: number;
  selectedLocalCurrencyType?: string;
  members: HouseholdMember[];
}
