import type * as firestore from "firebase-admin/firestore";
import { FieldPath, FieldValue } from "firebase-admin/firestore";

import type { AssetAutomationRuntimeStorePort } from "../../../contexts/portfolio/automation/application/ports/out/assetAutomationRuntimePorts";
import type {
  AssetAutomationOperation,
  AssetAutomationTargetResult,
  DueAssetAutomationPlan,
} from "../../../contexts/portfolio/automation/domain/model/assetAutomationRuntime";
import { calculateEffectivePaymentDatePolicy } from "../../../contexts/portfolio/automation/domain/policies/effectivePaymentDate";
import { calculateLoanPrincipalPaymentPolicy } from "../../../contexts/portfolio/automation/domain/policies/loanPrincipalPayment";
import { parseYearMonth } from "../../../contexts/portfolio/automation/domain/value-objects/yearMonth";
import {
  followingRevisionDueDate,
  revisionAtDueDate,
  type AutomationScheduleRevision,
} from "../../../contexts/portfolio/automation/domain/policies/assetAutomationConfiguration";
import { normalizeLoanRepaymentMethod } from "../../../contexts/portfolio/automation/public";
import { nextActiveDueDate } from "../../../contexts/portfolio/automation/domain/policies/assetAutomationRestoration";
import { parseLocalDate } from "../../../contexts/portfolio/automation/domain/value-objects/localDate";
import { hash, optionalText as text, readAutomationRestorationHistory, record, safeVersion } from "./firebasePortfolioRuntimeValues";
import { FirebaseTransactionalOutbox } from "../outbox/firebaseTransactionalOutbox";
import { isDeviceOnlyHousehold } from "../privacy/deviceOnly";

const PLAN_COLLECTION = "assetAutomationPlans";
const scheduleFields = ["nextDueDate", "assetId", "operation", "status", "aggregateVersion"];
const COMPLETE_CURSOR_VERSION = 1;
const PLAN_PATH = /^households\/[^/]+\/assetAutomationPlans\/[^/]+$/u;

interface PlanPosition {
  readonly nextDueDate: string;
  readonly documentPath: string;
}

interface PlanCursor {
  readonly position?: PlanPosition;
  readonly skipped: readonly string[];
}

function timestampIso(value: unknown): string | undefined {
  if (typeof value === "string" && Number.isFinite(Date.parse(value))) {
    return new Date(value).toISOString();
  }
  if (
    typeof value === "object" &&
    value !== null &&
    "toDate" in value &&
    typeof (value as { toDate?: unknown }).toDate === "function"
  ) {
    const date = (value as { toDate(): Date }).toDate();
    return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
  }
  return undefined;
}

function operation(value: unknown): AssetAutomationOperation | undefined {
  return value === "savings-contribution" || value === "loan-repayment"
    ? value
    : undefined;
}

function encodeCursor(cursor: PlanCursor): string {
  return Buffer.from(JSON.stringify({
    v: COMPLETE_CURSOR_VERSION,
    ...cursor.position,
    ...(cursor.skipped.length ? { skipped: cursor.skipped } : {}),
  }), "utf8").toString("base64url");
}

function decodeCursor(value: string): PlanCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    throw new Error("ASSET_AUTOMATION_CURSOR_INVALID");
  }
  const candidate = record(parsed);
  if (candidate?.v !== COMPLETE_CURSOR_VERSION) throw new Error("ASSET_AUTOMATION_CURSOR_INVALID");
  const { nextDueDate, documentPath, skipped = [] } = candidate;
  if (!Array.isArray(skipped) || skipped.some(key => typeof key !== "string" || !/^[a-f0-9]{64}$/u.test(key))) {
    throw new Error("ASSET_AUTOMATION_CURSOR_INVALID");
  }
  if (nextDueDate === undefined && documentPath === undefined && skipped.length) return { skipped };
  if (typeof nextDueDate !== "string" || !parseLocalDate(nextDueDate) ||
      typeof documentPath !== "string" || !PLAN_PATH.test(documentPath)) {
    throw new Error("ASSET_AUTOMATION_CURSOR_INVALID");
  }
  return { position: { nextDueDate, documentPath }, skipped };
}

function documentVersion(snapshot: firestore.DocumentSnapshot): string {
  return `${snapshot.updateTime?.seconds}:${snapshot.updateTime?.nanoseconds}`;
}

function duePlan(
  snapshot: firestore.QueryDocumentSnapshot,
): DueAssetAutomationPlan {
  const household = snapshot.ref.parent.parent;
  const data = snapshot.data();
  const nextDueDate = typeof data.nextDueDate === "string" ? data.nextDueDate : "";
  const assetId = text(data, "assetId");
  const parsedOperation = operation(data.operation);
  return {
    householdId: household?.id ?? "",
    planId: snapshot.id,
    ...(assetId === undefined ? {} : { assetId }),
    ...(parsedOperation === undefined ? {} : { operation: parsedOperation }),
    nextDueDate,
    ...(!parseLocalDate(nextDueDate) ? {
      invalidDateObservation: {
        status: data.status,
        aggregateVersion: safeVersion(data),
        documentVersion: documentVersion(snapshot),
      },
    } : {}),
    documentPath: snapshot.ref.path,
  };
}

function runtimeRevision(
  data: firestore.DocumentData,
): AutomationScheduleRevision | undefined {
  const revision = data.revision;
  const amountInWon = data.amountInWon;
  const configuredDay = data.configuredDay;
  const explicitMonth = text(data, "effectiveFromMonth");
  const instant = timestampIso(data.effectiveFrom ?? data.createdAt);
  const effectiveFromInstant =
    explicitMonth !== undefined && parseYearMonth(explicitMonth) !== undefined
      ? `${explicitMonth}-01T00:00:00+09:00`
      : instant;
  const effectiveFromMillis =
    effectiveFromInstant === undefined
      ? Number.NaN
      : Date.parse(effectiveFromInstant);
  if (
    typeof revision !== "number" ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    typeof amountInWon !== "number" ||
    !Number.isSafeInteger(amountInWon) ||
    amountInWon <= 0 ||
    typeof configuredDay !== "number" ||
    !Number.isSafeInteger(configuredDay) ||
    configuredDay < 1 ||
    configuredDay > 31 ||
    effectiveFromInstant === undefined ||
    !Number.isFinite(effectiveFromMillis)
  ) {
    return undefined;
  }
  const interest = data.annualInterestRate;
  const stopEffectiveAt = timestampIso(data.stopEffectiveAt);
  if (data.change === "resume" && data.stopEffectiveAt !== undefined && !stopEffectiveAt) return undefined;
  return {
    revision,
    ...(data.change === "suspend" || data.change === "resume" ? { change: data.change } : {}),
    ...(stopEffectiveAt ? { stopEffectiveAt } : {}),
    effectiveFromInstant,
    effectiveFromMillis,
    amountInWon,
    configuredDay,
    ...(typeof interest === "number" && Number.isFinite(interest)
      ? { annualInterestRate: interest }
      : {}),
    ...(text(data, "repaymentMethod") === undefined
      ? {}
      : { repaymentMethod: text(data, "repaymentMethod") }),
  };
}

function executionTargetId(plan: DueAssetAutomationPlan): string {
  return `${plan.documentPath}:${plan.invalidDateObservation ? "invalid-date" : plan.nextDueDate.slice(0, 7)}`;
}

function localMidnightMillis(value: string): number {
  return Date.parse(`${value}T00:00:00+09:00`);
}

export class FirebaseAssetAutomationRuntimeStore
  implements AssetAutomationRuntimeStorePort
{
  constructor(private readonly database: firestore.Firestore, private readonly visitHouseholdId?: string) {}

  /** 방문한 가구의 미처리 납입·상환만 월별 실행 키로 따라갑니다. */
  async settleOnVisit(asOfDate: string, processedAt: string) {
    const id = this.visitHouseholdId;
    if (!id || !isDeviceOnlyHousehold(id)) throw new Error("DEVICE_VISIT_REQUIRED");
    const due = await this.database.collection("households").doc(id).collection(PLAN_COLLECTION)
      .where("nextDueDate", "<=", asOfDate).select(...scheduleFields).get();
    let applied = 0;
    for (const doc of due.docs) {
      if (!["active", "recovering-before-stop"].includes(doc.get("status"))) continue;
      const plan = duePlan(doc);
      let nextDueDate = plan.nextDueDate;
      while (nextDueDate <= asOfDate) {
        if (applied >= 4) return false;
        const result = await this.applyNextDue({ plan: { ...plan, nextDueDate }, asOfDate,
          occurrenceId: "device-visit:" + asOfDate, processedAt });
        if (result.kind === "retryable-failure") throw new Error(result.code);
        if (result.kind !== "applied" && result.kind !== "already-processed") break;
        if (result.nextDueDate <= nextDueDate) throw new Error("AUTOMATION_DATE_NOT_ADVANCED");
        applied++;
        nextDueDate = result.nextDueDate;
      }
    }
    return true;
  }

  async listDuePlans(input: {
    readonly asOfDate: string;
    readonly cursor?: string;
    readonly limit: number;
  }) {
    if (!parseLocalDate(input.asOfDate)) {
      throw new Error("INVALID_AUTOMATION_AS_OF_DATE");
    }
    if (!Number.isSafeInteger(input.limit) || input.limit <= 0) {
      throw new Error("INVALID_AUTOMATION_PAGE_SIZE");
    }
    let query: firestore.Query = this.database
      .collectionGroup(PLAN_COLLECTION)
      .where("status", "in", ["active", "recovering-before-stop"])
      .where("nextDueDate", "<=", input.asOfDate)
      .orderBy("nextDueDate", "asc")
      .orderBy(FieldPath.documentId(), "asc");
    const cursor: PlanCursor = input.cursor === undefined ? { skipped: [] } : decodeCursor(input.cursor);
    let position = cursor.position;
    if (position) {
      query = query.startAfter(
        position.nextDueDate,
        this.database.doc(position.documentPath),
      );
    }
    // 손상된 날짜는 정렬 기준으로 재사용하지 않습니다. 삭제 가구 등 쿼리에 남는 문서만
    // 직전의 유효 위치부터 다시 읽어 제외하고, 복구된 정상 문서는 즉시 처리합니다.
    const ignored = new Set(cursor.skipped);
    // 실행 전 트랜잭션이 원본과 개정 이력을 다시 검증하므로 탐색 시 금액·금리는 열지 않습니다.
    const snapshot = await query.select(...scheduleFields)
      .limit(input.limit + ignored.size).get();
    const plans: DueAssetAutomationPlan[] = [];
    const skipped: string[] = [];
    for (const document of snapshot.docs) {
      const plan = duePlan(document);
      if (plan.invalidDateObservation || !PLAN_PATH.test(plan.documentPath)) {
        const key = hash(plan.documentPath);
        skipped.push(key);
        if (ignored.has(key)) continue;
      } else {
        position = { nextDueDate: plan.nextDueDate, documentPath: plan.documentPath };
        skipped.length = 0;
      }
      plans.push(plan);
      if (plans.length === input.limit) break;
    }
    return plans.length ? { plans, nextCursor: encodeCursor({ position, skipped }) } : { plans };
  }

  async applyNextDue(input: {
    readonly plan: DueAssetAutomationPlan;
    readonly asOfDate: string;
    readonly occurrenceId: string;
    readonly processedAt: string;
  }): Promise<AssetAutomationTargetResult> {
    if (this.visitHouseholdId !== undefined ? input.plan.householdId !== this.visitHouseholdId :
        isDeviceOnlyHousehold(input.plan.householdId)) {
      return { kind: "skipped", targetId: executionTargetId(input.plan), code: "DEVICE_VISIT_REQUIRED" };
    }
    if (
      !parseLocalDate(input.asOfDate) ||
      !Number.isFinite(Date.parse(input.processedAt)) ||
      input.plan.documentPath !==
        `households/${input.plan.householdId}/${PLAN_COLLECTION}/${input.plan.planId}`
    ) {
      return {
        kind: "needs-attention",
        targetId: executionTargetId(input.plan),
        code: "AUTOMATION_TARGET_INVALID",
      };
    }
    const planReference = this.database.doc(input.plan.documentPath);
    const household = planReference.parent.parent!;
    const targetMonth = input.plan.nextDueDate.slice(0, 7);

    try {
      return await this.database.runTransaction(async (transaction) => {
        const markNeedsAttention = (code: string, targetId: string): AssetAutomationTargetResult => {
          transaction.update(planReference, {
            status: "needs-attention",
            attentionCode: code,
            updatedAt: FieldValue.serverTimestamp(),
          });
          return { kind: "needs-attention", targetId, code };
        };
        const [householdSnapshot, planSnapshot] = await transaction.getAll(household, planReference);
        const householdData = householdSnapshot.data();
        if (!householdData || (householdData.lifecycleState ?? "active") !== "active" || householdData.deletedAt != null) {
          return { kind: "skipped", targetId: executionTargetId(input.plan), code: "HOUSEHOLD_NOT_ACTIVE" } as const;
        }
        if (!planSnapshot.exists) {
          return {
            kind: "skipped",
            targetId: executionTargetId(input.plan),
            code: "PLAN_NOT_RUNNABLE",
          } as const;
        }
        const planData = planSnapshot.data()!;
        if (!parseLocalDate(input.plan.nextDueDate)) {
          const observed = input.plan.invalidDateObservation;
          if (!observed || (planData.status !== "active" && planData.status !== "recovering-before-stop") ||
              planData.status !== observed.status || safeVersion(planData) !== observed.aggregateVersion ||
              documentVersion(planSnapshot) !== observed.documentVersion ||
              planData.nextDueDate !== input.plan.nextDueDate) {
            return { kind: "skipped", targetId: executionTargetId(input.plan), code: "PLAN_NOT_DUE" } as const;
          }
          return markNeedsAttention("INVALID_TARGET_MONTH", executionTargetId(input.plan));
        }
        const assetId = text(planData, "assetId");
        const parsedOperation = operation(planData.operation);
        if (assetId === undefined || parsedOperation === undefined) {
          return markNeedsAttention("AUTOMATION_PLAN_IDENTITY_INVALID", executionTargetId(input.plan));
        }
        if (
          (input.plan.assetId !== undefined && input.plan.assetId !== assetId) ||
          (input.plan.operation !== undefined &&
            input.plan.operation !== parsedOperation)
        ) {
          return {
            kind: "retryable-failure",
            targetId: executionTargetId(input.plan),
            code: "AUTOMATION_PLAN_CHANGED",
          } as const;
        }

        const executionKey = `${input.plan.householdId}:${assetId}:${parsedOperation}:${targetMonth}`;
        const executionHash = hash(executionKey);
        const executionReference = household
          .collection("assetAutomationExecutions")
          .doc(executionHash);
        const receiptReference = household
          .collection("assetAutomationExecutionReceipts")
          .doc(executionHash);
        const canonicalAssetReference = household.collection("assets").doc(assetId);
        const [
          executionSnapshot,
          receiptSnapshot,
          canonicalAssetSnapshot,
        ] = await transaction.getAll(
          executionReference,
          receiptReference,
          canonicalAssetReference,
        );

        if (executionSnapshot.exists) {
          return {
            kind: "already-processed",
            executionKey,
            executionId:
              text(executionSnapshot.data(), "executionId") ??
              `automation-execution-${executionHash}`,
            assetId,
            operation: parsedOperation,
            targetMonth,
            nextDueDate:
              text(planData, "nextDueDate") ?? input.plan.nextDueDate,
          } as const;
        }
        if (receiptSnapshot.exists) {
          return markNeedsAttention("AUTOMATION_RECEIPT_WITHOUT_EXECUTION", executionTargetId(input.plan));
        }

        const status = text(planData, "status");
        const currentDue = text(planData, "nextDueDate");
        if (
          (status !== "active" && status !== "recovering-before-stop") ||
          currentDue !== input.plan.nextDueDate ||
          currentDue > input.asOfDate
        ) {
          return {
            kind: "skipped",
            targetId: executionKey,
            code: currentDue !== input.plan.nextDueDate || currentDue > input.asOfDate
              ? "PLAN_NOT_DUE"
              : "PLAN_NOT_RUNNABLE",
          } as const;
        }

        const stopEffectiveAt = timestampIso(planData.stopEffectiveAt);
        if (
          status === "recovering-before-stop" &&
          stopEffectiveAt !== undefined &&
          localMidnightMillis(input.plan.nextDueDate) >= Date.parse(stopEffectiveAt)
        ) {
          transaction.update(planReference, {
            status: text(planData, "statusAfterRecovery") ?? "suspended",
            updatedAt: FieldValue.serverTimestamp(),
          });
          return {
            kind: "skipped",
            targetId: executionKey,
            code: "PLAN_NOT_RUNNABLE",
          } as const;
        }

        const canonicalAssetData = canonicalAssetSnapshot.data();
        const assetData = canonicalAssetData ?? {};
        const lifecycle =
          text(canonicalAssetData, "lifecycleState");
        if (
          !canonicalAssetSnapshot.exists ||
          text(assetData, "householdId") !== input.plan.householdId ||
          lifecycle !== "active"
        ) {
          return {
            kind: "skipped",
            targetId: executionKey,
            code: "ASSET_NOT_ACTIVE",
          } as const;
        }
        const assetType = text(assetData, "type");
        if (
          (parsedOperation === "savings-contribution" &&
            (assetType !== "savings" ||
              !["installment", "적금"].includes(text(assetData, "subType") ?? ""))) ||
          (parsedOperation === "loan-repayment" && assetType !== "loan")
        ) {
          return markNeedsAttention("PLAN_ASSET_TYPE_MISMATCH", executionKey);
        }

        const currentBalance = assetData.currentBalance;
        if (typeof currentBalance !== "number" || !Number.isSafeInteger(currentBalance) || currentBalance < 0) {
          return markNeedsAttention("INVALID_ASSET_BALANCE", executionKey);
        }
        const revisionSnapshot = await transaction.get(household
          .collection("assetAutomationPlanRevisions")
          .where("planId", "==", input.plan.planId));
        if (revisionSnapshot.empty) {
          return markNeedsAttention("AUTOMATION_REVISION_NOT_FOUND", executionKey);
        }
        const revisions: AutomationScheduleRevision[] = [];
        const revisionSet = new Set<number>();
        for (const document of revisionSnapshot.docs) {
          const data = document.data();
          const revision = runtimeRevision(data);
          if (!revision || revisionSet.has(revision.revision) ||
              text(data, "householdId") !== input.plan.householdId ||
              text(data, "assetId") !== assetId || operation(data.operation) !== parsedOperation) {
            return markNeedsAttention("AUTOMATION_REVISION_INVALID", executionKey);
          }
          revisions.push(revision);
          revisionSet.add(revision.revision);
        }
        if (!revisionSet.has(planData.currentRevision)) {
          return markNeedsAttention("AUTOMATION_REVISION_INVALID", executionKey);
        }
        revisions.sort((a, b) => a.effectiveFromMillis - b.effectiveFromMillis || a.revision - b.revision);
        const selected = revisionAtDueDate(
          revisions,
          input.plan.nextDueDate,
          text(planData, "firstApplicableMonth") === targetMonth &&
            text(planData, "activationMonthDisposition") === "applicable",
        );
        if (selected === undefined) return markNeedsAttention("AUTOMATION_REVISION_NOT_FOUND", executionKey);
        const due = calculateEffectivePaymentDatePolicy(targetMonth, selected.configuredDay);
        if (selected.change === "suspend" || due.kind !== "success" || due.effectiveDate !== input.plan.nextDueDate) {
          return markNeedsAttention("AUTOMATION_NEXT_DUE_DATE_MISMATCH", executionKey);
        }

        let appliedAmount = selected.amountInWon;
        let resultingBalance = currentBalance + appliedAmount;
        if (parsedOperation === "loan-repayment") {
          const method = normalizeLoanRepaymentMethod(
            selected.repaymentMethod ?? "",
          );
          if (method === undefined) {
            return markNeedsAttention("UNSUPPORTED_LOAN_REPAYMENT_METHOD", executionKey);
          }
          const repayment = calculateLoanPrincipalPaymentPolicy({
            balance: currentBalance,
            annualInterestRate: selected.annualInterestRate ?? Number.NaN,
            monthlyPayment: selected.amountInWon,
            method,
          });
          if (repayment.kind === "validation-error") {
            return markNeedsAttention(repayment.code, executionKey);
          }
          if (repayment.kind === "unsupported-method") {
            return {
              kind: "skipped",
              targetId: executionKey,
              code: "UNSUPPORTED_LOAN_REPAYMENT_METHOD",
            } as const;
          }
          appliedAmount = repayment.principal;
          resultingBalance = repayment.resultingBalance;
        }

        if (!Number.isSafeInteger(resultingBalance)) {
          return markNeedsAttention("INVALID_ASSET_BALANCE", executionKey);
        }

        const nextPayment = followingRevisionDueDate(targetMonth, selected, revisions);
        if (nextPayment === undefined) {
          return markNeedsAttention("AUTOMATION_REVISION_NOT_FOUND", executionKey);
        }
        const nextDueDate = nextActiveDueDate(nextPayment, readAutomationRestorationHistory(planData));
        if (!nextDueDate) {
          return markNeedsAttention("INVALID_AUTOMATION_RESTORATION_STATE", executionKey);
        }
        const planVersion = safeVersion(planData) + 1;
        const assetVersion = safeVersion(assetData) + 1;
        const executionId = `automation-execution-${executionHash}`;
        const balanceDelta = resultingBalance - currentBalance;
        const finalStatus =
          status === "recovering-before-stop" &&
          stopEffectiveAt !== undefined &&
          localMidnightMillis(nextDueDate) >= Date.parse(stopEffectiveAt)
            ? text(planData, "statusAfterRecovery") ?? "suspended"
            : status;
        const lastMonthField =
          parsedOperation === "savings-contribution"
            ? "lastAutoContributionMonth"
            : "lastAutoRepaymentMonth";
        const canonicalAutomation = record(canonicalAssetData?.automation) ?? {};

        transaction.set(
          canonicalAssetReference,
          {
            assetId,
            householdId: input.plan.householdId,
            lifecycleState: "active",
            currentBalance: resultingBalance,
            aggregateVersion: assetVersion,
            automation: {
              ...canonicalAutomation,
              [lastMonthField]: targetMonth,
            },
            schemaVersion: 1,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true },
        );
        transaction.update(planReference, {
          nextDueDate,
          lastAppliedMonth: targetMonth,
          status: finalStatus,
          aggregateVersion: planVersion,
          lastExecutionKey: executionKey,
          updatedAt: FieldValue.serverTimestamp(),
        });
        transaction.create(executionReference, {
          executionId,
          executionKey,
          occurrenceId: input.occurrenceId,
          householdId: input.plan.householdId,
          planId: input.plan.planId,
          assetId,
          operation: parsedOperation,
          targetMonth,
          effectiveDate: due.effectiveDate,
          appliedRevision: selected.revision,
          appliedAmountInWon: appliedAmount,
          balanceDeltaInWon: balanceDelta,
          resultingBalanceInWon: resultingBalance,
          resultingAssetVersion: assetVersion,
          status: "applied",
          processedAt: input.processedAt,
          schemaVersion: 1,
          createdAt: FieldValue.serverTimestamp(),
        });
        transaction.create(receiptReference, {
          receiptId: executionHash,
          executionId,
          executionKey,
          occurrenceId: input.occurrenceId,
          householdId: input.plan.householdId,
          resultingAssetVersion: assetVersion,
          status: "completed",
          terminalAt: input.processedAt,
          schemaVersion: 1,
          createdAt: FieldValue.serverTimestamp(),
        });

        const outbox = new FirebaseTransactionalOutbox(this.database);
        outbox.append(transaction, {
          eventId: hash(`${executionKey}\u0000AssetAutomationApplied.v1`),
          eventType: "AssetAutomationApplied.v1",
          householdId: input.plan.householdId,
          aggregateId: input.plan.planId,
          aggregateVersion: planVersion,
          occurredAt: input.processedAt,
          correlationId: input.occurrenceId,
          causationId: executionKey,
          payload: {
            assetId,
            operation: parsedOperation,
            targetMonth,
            effectiveDate: due.effectiveDate,
            appliedAmount,
            executionId,
            resultingAssetVersion: assetVersion,
          },
        });
        outbox.append(transaction, {
          eventId: hash(`${executionKey}\u0000AssetValuationChanged.v1`),
          eventType: "AssetValuationChanged.v1",
          householdId: input.plan.householdId,
          aggregateId: assetId,
          aggregateVersion: assetVersion,
          occurredAt: input.processedAt,
          correlationId: input.occurrenceId,
          causationId: executionKey,
          payload: {
            assetId,
            assetType,
            lifecycleState: "active",
            previousSignedBalance:
              assetType === "loan" ? -Math.abs(currentBalance) : currentBalance,
            currentSignedBalance:
              assetType === "loan"
                ? -Math.abs(resultingBalance)
                : resultingBalance,
            valuationAsOf: input.processedAt,
            reason: "automation",
          },
        });

        return {
          kind: "applied",
          executionKey,
          executionId,
          assetId,
          operation: parsedOperation,
          targetMonth,
          nextDueDate,
        } as const;
      });
    } catch {
      return {
        kind: "retryable-failure",
        targetId: executionTargetId(input.plan),
        code: "AUTOMATION_UOW_COMMIT_FAILED",
      };
    }
  }
}
