import { parseYearMonth, nextYearMonth } from "../value-objects/yearMonth";
import { parseLocalDate, seoulDate } from "../value-objects/localDate";
import type { AssetAutomationSubject, AssetAutomationPlan } from "../model/assetAutomationConfiguration";
import { normalizeLoanRepaymentMethod } from "../value-objects/loanRepaymentMethod";
import { calculateEffectivePaymentDatePolicy } from "./effectivePaymentDate";
import { firstMonthForInitialActivationPolicy } from "./firstAutomationMonth";

function followingMonth(value: string): string | undefined {
  const parsed = parseYearMonth(value);
  return parsed === undefined ? undefined : nextYearMonth(parsed);
}

export function validateAutomationConfiguration(
  asset: AssetAutomationSubject,
): string | undefined {
  const automation = asset.automation;
  const hasSavingsConfiguration =
    automation.recurringContributionAmount > 0 ||
    automation.recurringContributionDay > 0;
  if (
    hasSavingsConfiguration &&
    (asset.type !== "savings" || asset.subType !== "installment")
  ) {
    return "AUTOMATION_ASSET_TYPE_MISMATCH";
  }
  if (
    (automation.recurringContributionAmount === 0) !==
    (automation.recurringContributionDay === 0)
  ) {
    return "INVALID_AUTOMATION_PLAN";
  }
  const hasLoanConfiguration =
    automation.loanMonthlyPaymentAmount > 0 || automation.loanPaymentDay > 0;
  if (hasLoanConfiguration && asset.type !== "loan") {
    return "AUTOMATION_ASSET_TYPE_MISMATCH";
  }
  if (
    (automation.loanMonthlyPaymentAmount === 0) !==
    (automation.loanPaymentDay === 0)
  ) {
    return "INVALID_AUTOMATION_PLAN";
  }
  if (hasLoanConfiguration) {
    const method = normalizeLoanRepaymentMethod(automation.loanRepaymentMethod);
    if (
      method !== "equal-principal" &&
      method !== "equal-principal-and-interest"
    ) {
      return "UNSUPPORTED_LOAN_REPAYMENT_METHOD";
    }
  }
  return undefined;
}

function effectiveDate(month: string, day: number): string | undefined {
  const result = calculateEffectivePaymentDatePolicy(month, day);
  return result.kind === "success" ? result.effectiveDate : undefined;
}

/** 재개 당일은 포함하고, 일반 변경은 변경 시각 이후 도래하는 실행일에만 적용합니다. */
function firstConfiguredDueDate(input: {
  readonly earliestMonth: string;
  readonly configuredDay: number;
  readonly occurredAt: string;
  readonly resuming: boolean;
}): string | undefined {
  const changedOn = seoulDate(input.occurredAt);
  const currentMonth = changedOn.slice(0, 7);
  const month = input.earliestMonth > currentMonth ? input.earliestMonth : currentMonth;
  const candidate = effectiveDate(month, input.configuredDay);
  if (candidate === undefined) return undefined;
  if (input.resuming
    ? candidate >= changedOn
    : Date.parse(`${candidate}T00:00:00+09:00`) >= Date.parse(input.occurredAt)
  ) return candidate;
  const nextMonth = followingMonth(month);
  return nextMonth === undefined ? undefined : effectiveDate(nextMonth, input.configuredDay);
}

export interface AutomationScheduleRevision {
  readonly revision: number;
  readonly amountInWon: number;
  readonly configuredDay: number;
  readonly repaymentMethod?: string;
  readonly annualInterestRate?: number;
  readonly effectiveFromInstant: string;
  readonly effectiveFromMillis: number;
  readonly change?: "suspend" | "resume";
  readonly stopEffectiveAt?: string;
}

/** 적용일 자정에 이미 도래한 납입은 그날 중지·재개해도 당시 조건을 유지합니다. */
export function revisionAtDueDate(
  revisions: readonly AutomationScheduleRevision[],
  dueDate: string,
  initialMonthApplicable: boolean,
): AutomationScheduleRevision | undefined {
  const midnight = Date.parse(`${dueDate}T00:00:00+09:00`);
  let selected: AutomationScheduleRevision | undefined;
  for (const revision of revisions) {
    if (revision.effectiveFromMillis > midnight) {
      const initial = revision.revision === 1 && initialMonthApplicable;
      if (!initial && revision.change !== "resume") continue;
      if (seoulDate(revision.effectiveFromInstant) !== dueDate) continue;
      if (selected && selected.change !== "suspend" &&
          revision.stopEffectiveAt && Date.parse(revision.stopEffectiveAt) > midnight &&
          effectiveDate(dueDate.slice(0, 7), selected.configuredDay) === dueDate) break;
    }
    selected = revision;
  }
  return selected;
}

/** 이미 도래한 월은 당시 조건으로 남기고, 이후 변경·재개만 다음 실행일에 반영합니다. */
export function followingRevisionDueDate(
  targetMonth: string,
  applied: AutomationScheduleRevision,
  revisions: readonly AutomationScheduleRevision[],
): string | undefined {
  const month = followingMonth(targetMonth);
  if (month === undefined) return undefined;
  let candidate = effectiveDate(month, applied.configuredDay);
  for (const change of revisions) {
    if (change.revision <= applied.revision || change.change === "suspend") continue;
    if (candidate === undefined) return undefined;
    const resuming = change.change === "resume";
    const boundary = resuming && change.stopEffectiveAt ? change.stopEffectiveAt : change.effectiveFromInstant;
    if (Date.parse(`${candidate}T00:00:00+09:00`) < Date.parse(boundary)) break;
    candidate = firstConfiguredDueDate({
      earliestMonth: resuming ? month : candidate.slice(0, 7),
      configuredDay: change.configuredDay,
      occurredAt: change.effectiveFromInstant,
      resuming,
    });
  }
  return candidate;
}

function syncAutomationPlan(input: {
  readonly asset: AssetAutomationSubject;
  readonly previous?: AssetAutomationPlan;
  readonly operation: AssetAutomationPlan["operation"];
  readonly occurredAt: string;
}): AssetAutomationPlan | undefined {
  const { asset, previous, operation, occurredAt } = input;
  const savings = operation === "savings-contribution";
  const amount = savings
    ? asset.automation.recurringContributionAmount
    : asset.automation.loanMonthlyPaymentAmount;
  const day = savings
    ? asset.automation.recurringContributionDay
    : asset.automation.loanPaymentDay;
  const applicableType = savings
    ? asset.type === "savings" && asset.subType === "installment"
    : asset.type === "loan" &&
      ["equal-principal", "equal-principal-and-interest"].includes(
        normalizeLoanRepaymentMethod(asset.automation.loanRepaymentMethod) ?? "",
      );
  const active = applicableType && amount > 0 && day > 0;
  if (!active) {
    if (previous === undefined) return undefined;
    if (previous.status === "suspended" || previous.status === "recovering-before-stop") {
      return previous;
    }
    const hasOverdue = Date.parse(`${previous.nextDueDate}T00:00:00+09:00`) < Date.parse(occurredAt);
    return {
      ...previous,
      status: hasOverdue ? "recovering-before-stop" : "suspended",
      stopEffectiveAt: occurredAt,
      statusAfterRecovery: "suspended",
      currentRevision: previous.currentRevision + 1,
      aggregateVersion: previous.aggregateVersion + 1,
      updatedAt: occurredAt,
    };
  }

  const activatedOn = previous?.firstActivatedOn ?? seoulDate(occurredAt);
  const firstMonth = previous === undefined
    ? firstMonthForInitialActivationPolicy({
        assetCreatedOn: seoulDate(asset.createdAt),
        firstActivatedOn: activatedOn,
        configuredDay: day,
      })
    : {
        kind: "success" as const,
        firstApplicableMonth: previous.firstApplicableMonth,
        activationMonthDisposition: previous.activationMonthDisposition,
      };
  if (firstMonth.kind !== "success") return undefined;
  const lastAppliedMonth = savings
    ? asset.automation.lastAutoContributionMonth
    : asset.automation.lastAutoRepaymentMonth;
  const unprocessedMonth =
    lastAppliedMonth === ""
      ? firstMonth.firstApplicableMonth
      : followingMonth(lastAppliedMonth);
  if (unprocessedMonth === undefined || !parseYearMonth(unprocessedMonth)) return undefined;
  const nextMonth = unprocessedMonth < firstMonth.firstApplicableMonth
    ? firstMonth.firstApplicableMonth : unprocessedMonth;
  const repaymentMethod = savings
    ? undefined
    : normalizeLoanRepaymentMethod(asset.automation.loanRepaymentMethod);
  const configuration = {
    amountInWon: amount,
    configuredDay: day,
    ...(repaymentMethod === undefined ? {} : { repaymentMethod }),
    ...(savings ? {} : { annualInterestRate: asset.automation.loanInterestRate }),
  };
  const resuming = previous?.status === "suspended" || previous?.status === "recovering-before-stop";
  const configurationChanged =
    previous === undefined ||
    resuming ||
    previous.amountInWon !== amount ||
    previous.configuredDay !== day ||
    previous.repaymentMethod !== repaymentMethod ||
    previous.annualInterestRate !==
      (savings ? undefined : asset.automation.loanInterestRate);
  if (
    previous?.status === "active" &&
    !configurationChanged &&
    previous.lastAppliedMonth === (lastAppliedMonth || undefined)
  ) {
    return previous;
  }
  const previousDueIsOverdue =
    previous !== undefined &&
    previous.status !== "suspended" &&
    previous.nextDueDate <= seoulDate(occurredAt);
  const nextDueDate = previousDueIsOverdue
    ? previous.nextDueDate
    : configurationChanged && previous !== undefined
      ? firstConfiguredDueDate({
          earliestMonth: resuming ? nextMonth : previous.nextDueDate.slice(0, 7),
          configuredDay: day, occurredAt, resuming,
        })
      : effectiveDate(nextMonth, day);
  if (nextDueDate === undefined || !parseLocalDate(nextDueDate)) return undefined;
  const planId = `${asset.assetId}_${operation}`;
  return {
    planId,
    householdId: asset.householdId,
    assetId: asset.assetId,
    operation,
    kind: savings ? "savings-deposit" : "loan-repayment",
    status: "active",
    ...configuration,
    firstActivatedOn: activatedOn,
    activationMonthDisposition: firstMonth.activationMonthDisposition,
    firstApplicableMonth: firstMonth.firstApplicableMonth,
    nextDueDate,
    ...(lastAppliedMonth === "" ? {} : { lastAppliedMonth }),
    currentRevision:
      previous === undefined
        ? 1
        : previous.currentRevision + (configurationChanged ? 1 : 0),
    aggregateVersion: (previous?.aggregateVersion ?? 0) + 1,
    createdAt: previous?.createdAt ?? occurredAt,
    updatedAt: occurredAt,
  };
}

export function synchronizeAssetAutomationPlans(
  plans: readonly AssetAutomationPlan[],
  asset: AssetAutomationSubject,
  occurredAt: string,
): readonly AssetAutomationPlan[] | undefined {
  const operations: readonly AssetAutomationPlan["operation"][] = [
    "savings-contribution",
    "loan-repayment",
  ];
  const byOperation = new Map(
    plans
      .filter((plan) => plan.assetId === asset.assetId)
      .map((plan) => [plan.operation, plan]),
  );
  const replacements = plans.filter((plan) => plan.assetId !== asset.assetId);
  for (const operation of operations) {
    const amount = operation === "savings-contribution"
      ? asset.automation.recurringContributionAmount
      : asset.automation.loanMonthlyPaymentAmount;
    const previous = byOperation.get(operation);
    if (amount === 0 && previous === undefined) continue;
    const plan = syncAutomationPlan({
      asset,
      previous,
      operation,
      occurredAt,
    });
    if (plan === undefined) return undefined;
    replacements.push(plan);
  }
  return replacements;
}
