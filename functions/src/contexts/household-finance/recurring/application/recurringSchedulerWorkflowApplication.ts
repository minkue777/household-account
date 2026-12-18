import { decideRecurringTarget } from "../domain/policies/recurringProcessingPolicy";
import { findDueRecurringMonths, nextRecurringMonth } from "../domain/policies/recurringSchedule";
import type {
  ProcessDueRecurringPlansResult,
  RecurringSchedulerWorkflowInputPort,
} from "./ports/in/recurringSchedulerWorkflowInputPort";
import type {
  RecurringFinanceUnitOfWork,
  RecurringProcessingClock,
  RecurringProcessingIds,
} from "./ports/out/recurringProcessingPorts";

interface PageCursor {
  readonly asOfDate: string;
  readonly afterPlanId?: string;
  readonly resumePlanId?: string;
  readonly afterMonth?: string;
}

function checkpoint(cursor: PageCursor): string {
  return `recurring:v2:${encodeURIComponent(JSON.stringify(cursor))}`;
}

export function createRecurringSchedulerWorkflowApplication(dependencies: {
  unitOfWork: RecurringFinanceUnitOfWork;
  clock: RecurringProcessingClock;
  ids: RecurringProcessingIds;
}): RecurringSchedulerWorkflowInputPort {
  const processTarget = async (input: {
    householdId: string;
    planId: string;
    targetMonth: string;
    asOfDate: string;
  }) => {
    const executionKey = `${input.planId}:${input.targetMonth}`;
    return dependencies.unitOfWork.transact(
      input,
      (state) =>
        decideRecurringTarget({
          state,
          ...input,
          idempotencyKey: executionKey,
          processedAt: dependencies.clock.now(),
          ledgerTransactionId: dependencies.ids.transactionId(executionKey),
          transactionEventId: dependencies.ids.eventId(
            executionKey,
            "TransactionRecorded.v1",
          ),
          processedEventId: dependencies.ids.eventId(
            executionKey,
            "RecurringPlanProcessed.v1",
          ),
        }),
    );

  };

  return {
    processMonth(input) {
      return processTarget({
        householdId: input.householdId,
        planId: input.planId,
        targetMonth: input.targetMonth,
        asOfDate: dependencies.clock.localDate(),
      });
    },
    async processDue(input): Promise<ProcessDueRecurringPlansResult> {
      if (!Number.isSafeInteger(input.limit) || input.limit <= 0) {
        return { kind: "validation-error", code: "INVALID_PAGE_LIMIT" };
      }
      let cursor: PageCursor = { asOfDate: input.asOfDate };
      if (input.checkpoint !== undefined) {
        try {
          if (!input.checkpoint.startsWith("recurring:v2:")) throw new Error();
          cursor = JSON.parse(decodeURIComponent(input.checkpoint.slice("recurring:v2:".length))) as PageCursor;
          if (cursor.asOfDate !== input.asOfDate || (cursor.afterPlanId !== undefined && typeof cursor.afterPlanId !== "string") || (cursor.resumePlanId !== undefined && typeof cursor.resumePlanId !== "string") || (cursor.afterMonth !== undefined && (typeof cursor.afterMonth !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/u.test(cursor.afterMonth)))) throw new Error();
        } catch { return { kind: "validation-error", code: "INVALID_CHECKPOINT" }; }
      }
      const page = await dependencies.unitOfWork.readPlanPage({ afterPlanId: cursor.afterPlanId, limit: input.limit });
      const results = [];
      let afterPlanId = cursor.afterPlanId;
      for (const plan of page.plans) {
        if (results.length === input.limit) return { kind: "success", results, completed: false, nextCheckpoint: checkpoint({ asOfDate: input.asOfDate, afterPlanId }) };
        // 목록에 금액이 없는 경우 실제 처리 트랜잭션에서 원본의 금액·상태를 확인합니다.
        if (!plan.active || (plan.amountInWon !== undefined && (!Number.isSafeInteger(plan.amountInWon) || plan.amountInWon <= 0))) {
          results.push({ kind: "no-data" as const, planId: plan.planId, reason: !plan.active ? "INACTIVE_PLAN" as const : "NON_POSITIVE_PLAN_AMOUNT" as const });
          afterPlanId = plan.planId;
          continue;
        }
        const afterMonth = cursor.resumePlanId === plan.planId ? cursor.afterMonth : undefined;
        const firstApplicableMonth = [plan.firstApplicableMonth,
          ...(plan.processedThroughMonth === undefined ? [] : [nextRecurringMonth(plan.processedThroughMonth)]),
          ...(afterMonth === undefined ? [] : [nextRecurringMonth(afterMonth)]),
        ].sort().at(-1)!;
        const due = findDueRecurringMonths({
          plan: { planId: plan.planId, createdOn: `${plan.firstApplicableMonth}-01`, requestedDay: plan.dayOfMonth, firstApplicableMonth, active: true },
          asOfDate: input.asOfDate, completedMonths: [], limit: input.limit - results.length + 1,
        });
        if (due.kind !== "success") return { kind: "validation-error", code: due.code };
        let previousMonth = afterMonth;
        for (const targetMonth of due.months) {
          const resume = { asOfDate: input.asOfDate, afterPlanId, resumePlanId: plan.planId, afterMonth: previousMonth };
          if (results.length === input.limit) return { kind: "success", results, completed: false, nextCheckpoint: checkpoint(resume) };
          const result = await processTarget({ householdId: plan.householdId, planId: plan.planId, targetMonth, asOfDate: input.asOfDate });
          if (result.kind === "retryable-failure") return {
            kind: "partial-failure", results: [...results, { ...result, code: "RECURRING_TARGET_PROCESS_FAILED" }],
            retryFromCheckpoint: checkpoint(resume), completed: false,
          };
          results.push(result);
          if (result.kind === "no-data" && (result.reason === "INACTIVE_HOUSEHOLD" ||
              (plan.amountInWon === undefined && result.reason !== "NOT_DUE"))) break;
          previousMonth = targetMonth;
        }
        afterPlanId = plan.planId;
      }
      return { kind: "success", results, completed: page.nextCursor === undefined,
        ...(page.nextCursor === undefined ? {} : { nextCheckpoint: checkpoint({ asOfDate: input.asOfDate, afterPlanId: page.nextCursor }) }),
      };
    },
  };
}
