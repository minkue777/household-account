import type {
  ProcessRecurringTargetResult,
  RecurringProcessingDecision,
  RecurringProcessingState,
  RecurringProcessPlan,
} from "../../../domain/model/recurringProcessing";

export interface RecurringTarget {
  readonly householdId: string;
  readonly planId: string;
  readonly targetMonth: string;
}

// 방문 시에는 정산할 달을 찾는 데 필요한 공개 일정만 읽습니다.
export type RecurringPlanCandidate = Pick<RecurringProcessPlan,
  "householdId" | "planId" | "active" | "firstApplicableMonth" | "dayOfMonth" | "processedThroughMonth"
> & Partial<RecurringProcessPlan>;

export interface RecurringFinanceUnitOfWork {
  transact(
    target: RecurringTarget,
    decide: (state: RecurringProcessingState) => RecurringProcessingDecision,
  ): Promise<ProcessRecurringTargetResult>;
  readPlanPage(input: { readonly afterPlanId?: string; readonly limit: number }): Promise<{
    readonly plans: readonly RecurringPlanCandidate[];
    readonly nextCursor?: string;
  }>;
}

export interface RecurringProcessingClock {
  now(): string;
  localDate(): string;
}

export interface RecurringProcessingIds {
  transactionId(executionKey: string): string;
  eventId(executionKey: string, eventType: string): string;
}
