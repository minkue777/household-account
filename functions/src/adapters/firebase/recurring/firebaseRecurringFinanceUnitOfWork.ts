import { createHash } from "node:crypto";

import type * as firestore from "firebase-admin/firestore";
import { FieldValue } from "firebase-admin/firestore";

import type { RecurringFinanceUnitOfWork, RecurringPlanCandidate, RecurringTarget } from "../../../contexts/household-finance/recurring/application/ports/out/recurringProcessingPorts";
import { nextRecurringMonth } from "../../../contexts/household-finance/recurring/domain/policies/recurringSchedule";
import type {
  RecurringExecution,
  RecurringProcessPlan,
  RecurringProcessReceipt,
  RecurringProcessingDecision,
  RecurringProcessingState,
} from "../../../contexts/household-finance/recurring/domain/model/recurringProcessing";
import { FirebaseTransactionalOutbox } from "../outbox/firebaseTransactionalOutbox";
import { recurringLedgerDocument } from "../ledger/ledgerDocumentMapping";
import { privateFieldNames } from "../privacy/fieldPolicy";
import { wasEncryptedField } from "../privacy/protectedFirestore";
import { isDeviceOnlyHousehold } from "../privacy/deviceOnly";

function hash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function planChanges(snapshot: firestore.DocumentSnapshot, encrypted: boolean, next: firestore.DocumentData) {
  const current = snapshot.data();
  if (!current) return next;
  const sensitive = encrypted ? privateFieldNames(snapshot.ref.path, next) : [];
  const changes = Object.fromEntries(Object.entries(next).filter(([name, value]) =>
    current[name] !== value || (sensitive.includes(name) && !wasEncryptedField(snapshot, name))));
  // 최상위 구형 계획을 암호화할 때는 실제로 변경된 필드와 함께 소속도 전달합니다.
  if (sensitive.some(name => name in changes)) changes.householdId = next.householdId;
  return changes;
}

function text(
  data: FirebaseFirestore.DocumentData | undefined,
  ...fields: readonly string[]
): string | undefined {
  for (const field of fields) {
    const value = data?.[field];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return undefined;
}

function numberValue(
  data: FirebaseFirestore.DocumentData | undefined,
  fallback: number,
  ...fields: readonly string[]
): number {
  for (const field of fields) {
    const value = data?.[field];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return fallback;
}

const scheduleFields = ["householdId", "planId", "dayOfMonth", "active", "isActive", "firstApplicableMonth",
  "processedThroughMonth", "lifecycleState", "deletedAt"];

function mapSchedule(id: string, data?: firestore.DocumentData): RecurringPlanCandidate | undefined {
  const householdId = text(data, "householdId");
  const firstApplicableMonth = text(data, "firstApplicableMonth");
  if (!householdId || !firstApplicableMonth || data?.lifecycleState === "deleted" || data?.deletedAt !== undefined) return;
  const processedThroughMonth = text(data, "processedThroughMonth");
  return {
    householdId,
    planId: text(data, "planId") ?? id,
    dayOfMonth: numberValue(data, 1, "dayOfMonth"),
    active: data?.active !== false && data?.isActive !== false,
    firstApplicableMonth,
    ...(processedThroughMonth ? { processedThroughMonth } : {}),
  };
}

function mapPlan(snapshot: firestore.DocumentSnapshot): RecurringProcessPlan | undefined {
  const data = snapshot.data();
  const schedule = mapSchedule(snapshot.id, data);
  const merchant = text(data, "merchant");
  const categoryId = text(data, "categoryId", "category");
  const creatorMemberId = text(data, "creatorMemberId", "createdBy");
  if (!schedule || !merchant || !categoryId || !creatorMemberId) return;
  return {
    ...schedule,
    merchant,
    amountInWon: numberValue(data, 0, "amountInWon", "amount"),
    categoryId,
    memo: text(data, "memo") ?? "",
    creatorMemberId,
    version: Math.max(1, numberValue(data, 1, "version", "aggregateVersion")),
  };
}

function mapExecution(
  snapshot: firestore.DocumentSnapshot,
): RecurringExecution | undefined {
  if (!snapshot.exists) return undefined;
  const data = snapshot.data();
  const executionKey = text(data, "executionKey");
  const planId = text(data, "planId");
  const targetMonth = text(data, "targetMonth");
  const effectiveDate = text(data, "effectiveDate");
  const ledgerTransactionId = text(data, "ledgerTransactionId");
  const processedAt = text(data, "processedAt");
  return executionKey !== undefined &&
    planId !== undefined &&
    targetMonth !== undefined &&
    effectiveDate !== undefined &&
    ledgerTransactionId !== undefined &&
    processedAt !== undefined
    ? {
        executionKey,
        planId,
        targetMonth,
        effectiveDate,
        status: "completed",
        ledgerTransactionId,
        processedAt,
        version: Math.max(1, numberValue(data, 1, "version")),
      }
    : undefined;
}

function mapReceipt(
  snapshot: firestore.DocumentSnapshot,
): RecurringProcessReceipt | undefined {
  if (!snapshot.exists) return undefined;
  const data = snapshot.data();
  const idempotencyKey = text(data, "idempotencyKey");
  const payloadSignature = text(data, "payloadSignature");
  const ledgerTransactionId = text(data, "ledgerTransactionId");
  return idempotencyKey !== undefined &&
    payloadSignature !== undefined &&
    ledgerTransactionId !== undefined
    ? { idempotencyKey, payloadSignature, ledgerTransactionId }
    : undefined;
}

export class FirebaseRecurringFinanceUnitOfWork
  implements RecurringFinanceUnitOfWork
{
  constructor(
    private readonly database: firestore.Firestore,
    private readonly onlyHouseholdId?: string,
  ) {}

  async readPlanPage(input: { readonly afterPlanId?: string; readonly limit: number }) {
    const plans = this.onlyHouseholdId === undefined
      ? this.database.collectionGroup("recurringPlans")
      : this.database.collection("households").doc(this.onlyHouseholdId).collection("recurringPlans");
    const legacyPlans = this.database.collection("recurring_expenses");
    let canonicalQuery = plans.orderBy("planId").limit(input.limit);
    let legacyQuery = (this.onlyHouseholdId === undefined
      ? legacyPlans
      : legacyPlans.where("householdId", "==", this.onlyHouseholdId)
    ).orderBy("__name__").limit(input.limit);
    if (input.afterPlanId !== undefined) {
      canonicalQuery = canonicalQuery.startAfter(input.afterPlanId);
      legacyQuery = legacyQuery.startAfter(input.afterPlanId);
    }
    const scheduleOnly = this.onlyHouseholdId !== undefined || !!process.env.DEVICE_ONLY_HOUSEHOLD_ID;
    const read = (query: firestore.Query) => (scheduleOnly ? query.select(...scheduleFields) : query).get();
    const [canonical, legacy] = await Promise.all([read(canonicalQuery), read(legacyQuery)]);
    const documents = new Map<string, firestore.DocumentSnapshot>();
    for (const doc of canonical.docs) documents.set(text(doc.data(), "planId") ?? doc.id, doc);
    const page = [...new Set([...documents.keys(), ...legacy.docs.map(doc => doc.id)])]
      .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
      .slice(0, input.limit);

    // planId가 없는 삭제 기록은 정렬 쿼리에 없을 수 있어 현재 페이지의 구형 계획만 원본과 대조합니다.
    const selected = new Set(page);
    const checks: firestore.DocumentReference[] = [];
    for (const doc of legacy.docs) {
      if (!selected.has(doc.id) || documents.has(doc.id)) continue;
      documents.set(doc.id, doc);
      const householdId = text(doc.data(), "householdId");
      if (householdId) checks.push(this.database.collection("households").doc(householdId).collection("recurringPlans").doc(doc.id));
    }
    if (checks.length) {
      const originals = scheduleOnly
        ? await this.database.getAll(...checks, { fieldMask: scheduleFields })
        : await this.database.getAll(...checks);
      for (const doc of originals) {
        if (doc.exists) documents.set(doc.id, doc);
      }
    }
    return {
      plans: page.flatMap(id => {
        const doc = documents.get(id)!;
        const owner = doc.get("householdId");
        if (this.onlyHouseholdId === undefined ? isDeviceOnlyHousehold(owner) : owner !== this.onlyHouseholdId) return [];
        return (scheduleOnly ? mapSchedule(doc.id, doc.data()) : mapPlan(doc)) ?? [];
      }),
      ...(page.length === input.limit ? { nextCursor: page.at(-1)! } : {}),
    };
  }

  async transact(
    { householdId, planId, targetMonth }: RecurringTarget,
    decide: (state: RecurringProcessingState) => RecurringProcessingDecision,
  ) {
    if (this.onlyHouseholdId !== undefined && this.onlyHouseholdId !== householdId) {
      return { kind: "retryable-failure" as const, planId, targetMonth, code: "RECURRING_PLAN_SCOPE_MISMATCH" };
    }
    if (!planId || !/^\d{4}-\d{2}$/u.test(targetMonth)) {
      return { kind: "retryable-failure" as const, planId, targetMonth, code: "INVALID_RECURRING_EXECUTION_KEY" };
    }
    const executionKey = `${planId}:${targetMonth}`;
    const household = this.database.collection("households").doc(householdId);
    const canonicalPlan = household.collection("recurringPlans").doc(planId);
    const legacyPlan = this.database.collection("recurring_expenses").doc(planId);
    const execution = household
      .collection("recurringExecutions")
      .doc(hash(executionKey));
    const receipt = household
      .collection("recurringExecutionReceipts")
      .doc(hash(executionKey));

    try {
      return await this.database.runTransaction(async (transaction) => {
        const [home, canonicalSnapshot, legacySnapshot, executionSnapshot, receiptSnapshot] =
          await transaction.getAll(household, canonicalPlan, legacyPlan, execution, receipt);
        const data = home.data();
        if (!data || (data.lifecycleState ?? "active") !== "active" || data.deletedAt != null) {
          return { kind: "no-data" as const, planId, targetMonth, reason: "INACTIVE_HOUSEHOLD" as const };
        }
        const plan = canonicalSnapshot.exists ? mapPlan(canonicalSnapshot) : mapPlan(legacySnapshot);
        if ((plan !== undefined && plan.householdId !== householdId) ||
            (legacySnapshot.exists && legacySnapshot.get("householdId") !== householdId)) {
          return { kind: "retryable-failure" as const, planId, targetMonth, code: "RECURRING_PLAN_SCOPE_MISMATCH" };
        }
        const priorExecution = mapExecution(executionSnapshot);
        const priorReceipt = mapReceipt(receiptSnapshot);
        const state: RecurringProcessingState = {
          plans: plan === undefined ? [] : [plan],
          ledgerTransactions: [],
          outboxEvents: [],
          executions: priorExecution === undefined ? [] : [priorExecution],
          receipts: priorReceipt === undefined ? [] : [priorReceipt],
        };
        const decision = decide(state);
        const previousThrough = plan?.processedThroughMonth;
        const expectedNext = previousThrough === undefined ? plan?.firstApplicableMonth : nextRecurringMonth(previousThrough);
        const advancesThrough = plan !== undefined && targetMonth === expectedNext && (decision.result.kind === "created" || decision.result.kind === "already-processed");
        if (decision.kind === "return") {
          if (advancesThrough) {
            if (canonicalSnapshot.exists) transaction.set(canonicalPlan, { processedThroughMonth: targetMonth }, { merge: true });
            if (legacySnapshot.exists) transaction.set(legacyPlan, { processedThroughMonth: targetMonth }, { merge: true });
          }
          return decision.result;
        }
        const createdLedger = decision.nextState.ledgerTransactions.find(
          (value) => value.recurringPlanId === planId &&
            value.recurringTargetMonth === targetMonth,
        );
        const createdExecution = decision.nextState.executions.find(
          (value) => value.executionKey === executionKey,
        );
        const createdReceipt = decision.nextState.receipts.find(
          (value) => value.idempotencyKey === executionKey,
        );
        if (
          plan === undefined ||
          createdLedger === undefined ||
          createdExecution === undefined ||
          createdReceipt === undefined
        ) {
          return {
            kind: "retryable-failure" as const,
            planId,
            targetMonth,
            code: "RECURRING_UOW_DECISION_INCOMPLETE",
          };
        }
        const canonicalLedger = household
          .collection("ledgerTransactions")
          .doc(createdLedger.transactionId);
        const canonicalLedgerSnapshot = await transaction.get(canonicalLedger);
        if (canonicalLedgerSnapshot.exists) {
          return {
            kind: "retryable-failure" as const,
            planId,
            targetMonth,
            code: "RECURRING_LEDGER_ID_COLLISION",
          };
        }
        const ledgerDocument = recurringLedgerDocument(
          householdId,
          createdLedger,
        );
        transaction.create(canonicalLedger, ledgerDocument);
        transaction.create(execution, {
          ...createdExecution,
          householdId,
          schemaVersion: 1,
          createdAt: FieldValue.serverTimestamp(),
        });
        transaction.create(receipt, {
          ...createdReceipt,
          householdId,
          status: "completed",
          terminalAt: createdExecution.processedAt,
          schemaVersion: 1,
          createdAt: FieldValue.serverTimestamp(),
        });
        const latestMonth = [
          targetMonth,
          text(canonicalSnapshot.data(), "lastProcessedMonth"),
          text(legacySnapshot.data(), "lastRegisteredMonth"),
        ]
          .filter((value): value is string => value !== undefined)
          .sort()
          .at(-1)!;
        transaction.set(
          canonicalPlan,
          planChanges(canonicalSnapshot, data.encryptionVersion === 1, {
            householdId: plan.householdId,
            planId: plan.planId,
            merchant: plan.merchant,
            amountInWon: plan.amountInWon,
            categoryId: plan.categoryId,
            dayOfMonth: plan.dayOfMonth,
            memo: plan.memo,
            active: plan.active,
            creatorMemberId: plan.creatorMemberId,
            firstApplicableMonth: plan.firstApplicableMonth,
            lifecycleState: "active",
            version: plan.version,
            aggregateVersion: plan.version,
            lastProcessedMonth: latestMonth,
            ...(advancesThrough ? { processedThroughMonth: targetMonth } : {}),
            lastExecutionKey: executionKey,
            processingCheckpointVersion: FieldValue.increment(1),
            schemaVersion: 2,
            updatedAt: FieldValue.serverTimestamp(),
            ...(canonicalSnapshot.exists
              ? {}
              : { createdAt: FieldValue.serverTimestamp() }),
          }),
          { merge: true },
        );
        transaction.set(
          legacyPlan,
          planChanges(legacySnapshot, data.encryptionVersion === 1, {
            householdId: plan.householdId,
            merchant: plan.merchant,
            amount: plan.amountInWon,
            category: plan.categoryId,
            dayOfMonth: plan.dayOfMonth,
            memo: plan.memo,
            isActive: plan.active,
            creatorMemberId: plan.creatorMemberId,
            firstApplicableMonth: plan.firstApplicableMonth,
            lifecycleState: "active",
            aggregateVersion: plan.version,
            lastRegisteredMonth: latestMonth,
            ...(advancesThrough ? { processedThroughMonth: targetMonth } : {}),
            lastExecutionKey: executionKey,
            schemaVersion: 1,
            updatedAt: FieldValue.serverTimestamp(),
            ...(legacySnapshot.exists
              ? {}
              : { createdAt: FieldValue.serverTimestamp() }),
          }),
          { merge: true },
        );
        const outbox = new FirebaseTransactionalOutbox(this.database);
        for (const event of decision.events) {
          outbox.append(transaction, {
            eventId: event.eventId,
            eventType: event.eventType,
            householdId,
            aggregateId:
              event.eventType === "TransactionRecorded.v1"
                ? event.transactionId
                : executionKey,
            aggregateVersion: 1,
            occurredAt: createdExecution.processedAt,
            correlationId: executionKey,
            causationId: executionKey,
            payload: {
              planId: event.planId,
              targetMonth: event.targetMonth,
              transactionId: event.transactionId,
              ...(event.eventType === "TransactionRecorded.v1"
                ? {
                    originChannel: createdLedger.originChannel,
                    creatorMemberId: createdLedger.creatorMemberId,
                  }
                : {}),
            },
          });
        }
        return decision.result;
      });
    } catch {
      return {
        kind: "retryable-failure" as const,
        planId,
        targetMonth,
        code: "RECURRING_UOW_COMMIT_FAILED",
      };
    }
  }

}
