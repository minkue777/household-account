import type { Firestore } from "firebase-admin/firestore";
import { expect } from "vitest";
import { categoryCatalogDocument } from "../../../support/category-catalog-document";
import { createLedgerHouseholdCommandHandlers } from "../../../../src/bootstrap/commands/ledgerHouseholdCommandHandlers";
import { createRecurringHouseholdCommandHandlers } from "../../../../src/bootstrap/commands/recurringHouseholdCommandHandlers";
import { FirebaseRecurringFinanceUnitOfWork } from "../../../../src/adapters/firebase/recurring/firebaseRecurringFinanceUnitOfWork";
import { createRecurringSchedulerWorkflowApplication } from "../../../../src/contexts/household-finance/recurring/application/recurringSchedulerWorkflowApplication";
import { createRecurringScheduledPages } from "../../../../src/operations/scheduling/recurringScheduledPages";
import { FirebaseLedgerTransactionReader } from "../../../../src/adapters/firebase/ledger/firebaseLedgerCommandRepository";
import { actor, execute, HOUSEHOLD_ID, REQUESTED_AT } from "./commandFixture";

export async function manageRecurringPlan(database: Firestore) {
  const categoryId = "category-recurring";
  await database.collection("households").doc(HOUSEHOLD_ID).collection("categoryCatalog").doc("current")
    .set(categoryCatalogDocument(HOUSEHOLD_ID, [{ categoryId, name: "정기", color: "#112233" }]));
  const handlers = createRecurringHouseholdCommandHandlers(database);
  const created = (await execute(
    handlers,
    "recurring.create-plan.v1",
    "recurring-create-1",
    {
      plan: {
        merchant: "통신비",
        amount: 50_000,
        category: categoryId,
        dayOfMonth: 25,
        memo: "휴대폰",
      },
    },
  )) as { planId: string };
  await execute(handlers, "recurring.update-plan.v1", "recurring-update-1", {
    expectedVersion: 1,
    planId: created.planId,
    changes: { amount: 55_000, dayOfMonth: 27, isActive: true },
  });
  await execute(handlers, "recurring.delete-plan.v1", "recurring-delete-1", {
    expectedVersion: 2,
    planId: created.planId,
  });

  const plan = await database
    .collection("households")
    .doc(HOUSEHOLD_ID)
    .collection("recurringPlans")
    .doc(created.planId)
    .get();
  expect(plan.data()).toMatchObject({
    creatorMemberId: actor.actingMemberId,
    amountInWon: 55_000,
    dayOfMonth: 27,
    lifecycleState: "deleted",
    aggregateVersion: 3,
  });
  expect(
    await database.collection("recurring_expenses").doc(created.planId).get(),
  ).toMatchObject({ exists: false });
  expect(
    (
      await database
        .collection("households")
        .doc(HOUSEHOLD_ID)
        .collection("recurringCommandReceipts")
        .get()
    ).size,
  ).toBe(3);
  const outbox = await database
    .collection("outboxEvents")
    .where("aggregateId", "==", created.planId)
    .get();
  expect(outbox.docs.map((snapshot) => snapshot.data().eventType)).toEqual([
    "RecurringPlanChanged",
    "RecurringPlanChanged",
    "RecurringPlanChanged",
  ]);
}

export async function processRecurringMonth(database: Firestore) {
  const household = database.collection("households").doc(HOUSEHOLD_ID);
  const planId = "recurring-midnight-plan";
  const plan = {
    householdId: HOUSEHOLD_ID,
    planId,
    merchant: "월 정기지출",
    amountInWon: 33_000,
    amount: 33_000,
    categoryId: "etc",
    category: "etc",
    dayOfMonth: 21,
    memo: "자동",
    active: true,
    isActive: true,
    creatorMemberId: actor.actingMemberId,
    firstApplicableMonth: "2026-07",
    lifecycleState: "active",
    version: 1,
    aggregateVersion: 1,
  };
  await household.collection("recurringPlans").doc(planId).set(plan);
  await database.collection("recurring_expenses").doc(planId).set(plan);
  const application = createRecurringSchedulerWorkflowApplication({
    unitOfWork: new FirebaseRecurringFinanceUnitOfWork(database),
    clock: { now: () => REQUESTED_AT, localDate: () => "2026-07-21" },
    ids: {
      transactionId: (key) => `recurring-ledger-${hashForTest(key)}`,
      eventId: (key, eventType) => `${hashForTest(key)}-${eventType}`,
    },

  });
  const input = {
    actor: { kind: "system" as const, capabilities: ["recurring.process"] as const },
    householdId: HOUSEHOLD_ID,
    planId,
    targetMonth: "2026-07",
  };
  const first = await application.processMonth(input);
  const replay = await application.processMonth(input);
  expect(first.kind).toBe("created");
  expect(replay.kind).toBe("already-processed");
  if (first.kind !== "created") throw new Error("expected recurring creation");
  expect(
    (await household.collection("ledgerTransactions").doc(first.ledgerTransactionId).get()).data(),
  ).toMatchObject({
    recurringPlanId: planId,
    recurringTargetMonth: "2026-07",
    creatorMemberId: actor.actingMemberId,
    amountInWon: 33_000,
    source: "recurring",
    cardType: "recurring",
    cardDisplay: "정기지출",
    cardLastFour: "정기지출",
  });
  expect(
    (await database.collection("expenses").doc(first.ledgerTransactionId).get()).exists,
  ).toBe(false);
  expect((await household.collection("recurringPlans").doc(planId).get()).data()).toMatchObject({
    lastProcessedMonth: "2026-07",
    lastExecutionKey: `${planId}:2026-07`,
    processingCheckpointVersion: 1,
  });
  expect((await household.collection("recurringExecutions").get()).size).toBe(1);
  expect((await household.collection("recurringExecutionReceipts").get()).size).toBe(1);
  const outbox = await database
    .collection("outboxEvents")
    .where("correlationId", "==", `${planId}:2026-07`)
    .get();
  expect(outbox.docs.map((snapshot) => snapshot.data().eventType).sort()).toEqual([
    "RecurringPlanProcessed",
    "TransactionRecorded",
  ]);
  const pages = createRecurringScheduledPages({
    database,
    asOfDate: "2026-07-21",
    processedAt: REQUESTED_AT,
    pageSize: 100,
  });
  const replayPage = await pages.nextPage();
  expect(replayPage).toMatchObject({
    checkpointAfter: "recurring:complete",
    targets: [],
  });
  expect(await pages.nextPage("recurring:complete")).toBeUndefined();

  const transactionId = first.ledgerTransactionId;
  const ledger = household.collection("ledgerTransactions").doc(transactionId);
  const reader = new FirebaseLedgerTransactionReader(database, HOUSEHOLD_ID);
  const handlers = createLedgerHouseholdCommandHandlers(database);
  const origin = {
    cardType: "recurring", source: "recurring", cardDisplay: "정기지출",
    recurringPlanId: planId, recurringTargetMonth: "2026-07",
  };
  expect(await reader.findTransaction(transactionId)).toMatchObject({ kind: "ready", value: { ...origin, aggregateVersion: 1 } });
  for (const [expectedVersion, patch, tags] of [
    [1, { tags: ["월납"] }, ["월납"]],
    [2, { memo: "수정", cardType: "manual", source: "manual", recurringPlanId: "other" }, ["월납"]],
    [3, { tags: [] }, []],
  ] as const) {
    const input = { transactionId, expectedVersion, patch };
    const result = await execute(handlers, "ledger.update-transaction.v1", `edit-recurring-${expectedVersion}`, input);
    const expected = { ...origin, aggregateVersion: expectedVersion + 1, memo: expectedVersion === 1 ? "자동" : "수정", tags };
    expect(result).toMatchObject(expected);
    expect(await reader.findTransaction(transactionId)).toMatchObject({ kind: "ready", value: expected });
    expect((await ledger.get()).data()).toMatchObject({
      ...expected, originChannel: "recurring", amountInWon: 33_000, amount: 33_000,
      accountingDate: "2026-07-21", date: "2026-07-21", localTime: "00:00", time: "00:00",
      categoryId: "etc", category: "etc", cardLastFour: "정기지출",
    });
  }
  expect((await household.collection("recurringPlans").doc(planId).get()).data()?.memo).toBe("자동");
  expect((await household.collection("ledgerTransactions").get()).size).toBe(1);
}

function hashForTest(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}
