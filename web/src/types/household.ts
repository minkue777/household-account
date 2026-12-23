// 가구 멤버
export interface HouseholdMember {
  id: string;
  name: string;
  aggregateVersion: number;
}

export type HomeSummaryCardKey =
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
  devicePilot?: boolean;
  androidBalanceViewerId?: string;
  defaultCategoryKey?: string;
  categoryCatalogVersion?: number;
  initializationStatus?: 'pending' | 'failed' | 'completed';
  homeSummaryConfig?: HomeSummaryConfig;
  homeSummaryConfigVersion?: number;
  members: HouseholdMember[];
}
