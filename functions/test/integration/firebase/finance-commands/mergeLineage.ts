import type { Firestore } from "firebase-admin/firestore";
import { expect } from "vitest";
import { createLedgerHouseholdCommandHandlers } from "../../../../src/bootstrap/commands/ledgerHouseholdCommandHandlers";
import { FirebaseTransformationLineageStore } from "../../../../src/adapters/firebase/ledger/firebaseTransformationLineageStore";
import { actor, execute, HOUSEHOLD_ID, REQUESTED_AT } from "./commandFixture";

export async function readWideMerge(database: Firestore) {
  const ledger = database.collection("households").doc(HOUSEHOLD_ID).collection("ledgerTransactions");
  const ids = Array.from({ length: 32 }, (_, i) => "source-" + i);
  const batch = database.batch();
  for (const [id, fields] of Object.entries({
    head: { captureLineageId: ids[0] },
    tail: { sourceFingerprint: ids[31] },
    combined: { mergeLeafIds: [ids[1], ids[30]] },
    unrelated: { mergeLeafIds: ["other"] },
  })) {
    batch.set(ledger.doc(id), { householdId: HOUSEHOLD_ID, ...fields });
  }
  await batch.commit();
  const store = new FirebaseTransformationLineageStore(database, actor, REQUESTED_AT);
  const state = await store.load({ captureLineageIds: ids, mergeLeafIds: ids });
  expect(state.transactions.map(item => item.transactionId).sort()).toEqual(["combined", "head", "tail"]);
}

export async function restoreMergeLineage(database: Firestore) {
  const household = database.collection("households").doc(HOUSEHOLD_ID);
  for (const [transactionId, amountInWon] of [
    ["expense-a", 40_000],
    ["expense-b", 60_000],
  ] as const) {
    await household.collection("ledgerTransactions").doc(transactionId).set({
      householdId: HOUSEHOLD_ID,
      transactionType: "expense",
      lifecycleState: "active",
      amountInWon,
      merchant: transactionId === "expense-a" ? "대상" : "원본",
      categoryId: "etc",
      memo: "",
      accountingDate:
        transactionId === "expense-a" ? "2026-07-21" : "2026-07-20",
      localTime: transactionId === "expense-a" ? "12:00" : "09:30",
      cardDisplay:
        transactionId === "expense-a" ? "target-card" : "source-card",
      cardType:
        transactionId === "expense-a" ? "local_currency" : "captured",
      aggregateVersion: 1,
      source: "manual",
      originChannel: "web",
      creatorMemberId: actor.actingMemberId,
      cardEvidence: "카드(1234)",
      captureLineageId: `lineage-${transactionId}`,
      localCurrencyType: "gyeonggi",
    });
  }
  const handlers = createLedgerHouseholdCommandHandlers(database);
  const mergedResponse = (await execute(
    handlers,
    "ledger.merge-transactions.v1",
    "merge-command-1",
    {
      targetTransactionId: "expense-a",
      sourceTransactionId: "expense-b",
      expectedVersions: { "expense-a": 1, "expense-b": 1 },
    },
  )) as {
    transactionId: string;
    transaction: Record<string, unknown>;
  };
  const mergedId = "merged:merge-command-1";
  expect(mergedResponse).toMatchObject({
    transactionId: mergedId,
    transaction: {
      transactionId: mergedId,
      householdId: HOUSEHOLD_ID,
      transactionType: "expense",
      amountInWon: 100_000,
      accountingDate: "2026-07-21",
      localTime: "12:00",
      cardDisplay: "target-card",
      cardType: "local_currency",
      lifecycleState: "active",
      aggregateVersion: 1,
      mergeLeafIds: ["expense-a", "expense-b"],
      localCurrencyType: "gyeonggi",
    },
  });
  expect((await household.collection("ledgerTransactions").doc(mergedId).get()).data()).toMatchObject({
    transactionType: "expense",
    amountInWon: 100_000,
    accountingDate: "2026-07-21",
    localTime: "12:00",
    cardDisplay: "target-card",
    cardType: "local_currency",
    lifecycleState: "active",
    aggregateVersion: 1,
    mergeLeafIds: ["expense-a", "expense-b"],
    localCurrencyType: "gyeonggi",
  });
  const mergedDocument = (
    await household.collection("ledgerTransactions").doc(mergedId).get()
  ).data();
  expect(mergedDocument).toMatchObject({
    transactionType: "expense",
    cardType: "local_currency",
    mergeLeafIds: ["expense-a", "expense-b"],
    localCurrencyType: "gyeonggi",
  });
  expect(mergedDocument?.mergedFrom).toEqual([
    expect.objectContaining({ amount: 40_000, category: "etc" }),
    expect.objectContaining({ amount: 60_000, category: "etc" }),
  ]);
  for (const transactionId of ["expense-a", "expense-b"]) {
    expect((await household.collection("ledgerTransactions").doc(transactionId).get()).data())
      .toMatchObject({ lifecycleState: "superseded", aggregateVersion: 2 });
  }
  expect((await database.collection("expenses").get()).empty).toBe(true);

  const restored = (await execute(
    handlers,
    "ledger.unmerge-transaction.v1",
    "unmerge-command-1",
    { transactionId: mergedId, expectedVersion: 1 },
  )) as { transactionIds: string[] };
  expect(restored.transactionIds).toEqual(["expense-a", "expense-b"]);
  expect((await household.collection("ledgerTransactions").doc("expense-a").get()).data()).toMatchObject({
    lifecycleState: "active",
    aggregateVersion: 3,
    transactionType: "expense",
    accountingDate: "2026-07-21",
    localTime: "12:00",
    cardDisplay: "target-card",
    cardType: "local_currency",
    localCurrencyType: "gyeonggi",
  });
  expect((await household.collection("ledgerTransactions").doc("expense-b").get()).data()).toMatchObject({
    lifecycleState: "active",
    aggregateVersion: 3,
    transactionType: "expense",
    accountingDate: "2026-07-21",
    localTime: "12:00",
    cardDisplay: "target-card",
    cardType: "local_currency",
    localCurrencyType: "gyeonggi",
  });
  expect((await household.collection("ledgerTransactions").doc(mergedId).get()).data()).toMatchObject({
    lifecycleState: "deleted",
    aggregateVersion: 2,
  });
  expect((await database.collection("expenses").get()).empty).toBe(true);
}

export async function flattenRepeatedMerge(database: Firestore) {
  const household = database.collection("households").doc(HOUSEHOLD_ID);
  const batch = database.batch();
  for (const [transactionId, amountInWon] of [
    ["A", 1_000],
    ["B", 2_000],
    ["C", 3_000],
  ] as const) {
    batch.set(household.collection("ledgerTransactions").doc(transactionId), {
      householdId: HOUSEHOLD_ID,
      transactionType: "expense",
      lifecycleState: "active",
      amountInWon,
      merchant: `merchant-${transactionId}`,
      categoryId: `category-${transactionId}`,
      memo: `memo-${transactionId}`,
      accountingDate: transactionId === "A" ? "2026-07-25" : "2026-07-20",
      localTime: transactionId === "A" ? "20:30" : "09:00",
      cardDisplay: transactionId === "A" ? "target-card" : "source-card",
      cardType: transactionId === "A" ? "local_currency" : "captured",
      aggregateVersion: 1,
      source: "android-notification",
      originChannel: "android",
      creatorMemberId: actor.actingMemberId,
      cardEvidence: `evidence-${transactionId}`,
      captureLineageId: `lineage-${transactionId}`,
    });
  }
  await batch.commit();
  const handlers = createLedgerHouseholdCommandHandlers(database);

  const first = (await execute(
    handlers,
    "ledger.merge-transactions.v1",
    "merge-ab-integration",
    {
      targetTransactionId: "A",
      sourceTransactionId: "B",
      expectedVersions: { A: 1, B: 1 },
    },
  )) as { transactionId: string };
  expect(first.transactionId).toBe("merged:merge-ab-integration");

  const second = (await execute(
    handlers,
    "ledger.merge-transactions.v1",
    "merge-abc-integration",
    {
      targetTransactionId: first.transactionId,
      sourceTransactionId: "C",
      expectedVersions: { [first.transactionId]: 1, C: 1 },
    },
  )) as {
    transactionId: string;
    transaction: Record<string, unknown>;
  };
  const finalMergedId = "merged:merge-abc-integration";
  expect(second).toMatchObject({
    transactionId: finalMergedId,
    transaction: {
      transactionId: finalMergedId,
      amountInWon: 6_000,
      mergeLeafIds: ["A", "B", "C"],
    },
  });
  expect(
    (
      await household
        .collection("ledgerTransactions")
        .doc(first.transactionId)
        .get()
    ).data(),
  ).toMatchObject({
    lifecycleState: "superseded",
    aggregateVersion: 2,
    mergeLeafIds: ["A", "B"],
  });
  const finalDocument = (
    await household.collection("ledgerTransactions").doc(finalMergedId).get()
  ).data();
  expect(finalDocument).toMatchObject({
    amountInWon: 6_000,
    mergeLeafIds: ["A", "B", "C"],
    intermediateMergeHistoryIds: [first.transactionId],
  });
  expect(finalDocument?.mergedFrom).toEqual([
    {
      merchant: "merchant-A",
      amount: 1_000,
      category: "category-A",
      memo: "memo-A",
    },
    {
      merchant: "merchant-B",
      amount: 2_000,
      category: "category-B",
      memo: "memo-B",
    },
    {
      merchant: "merchant-C",
      amount: 3_000,
      category: "category-C",
      memo: "memo-C",
    },
  ]);

  const restored = (await execute(
    handlers,
    "ledger.unmerge-transaction.v1",
    "unmerge-abc-integration",
    { transactionId: finalMergedId, expectedVersion: 1 },
  )) as { transactionIds: string[] };
  expect(restored.transactionIds).toEqual(["A", "B", "C"]);
  for (const transactionId of restored.transactionIds) {
    expect(
      (
        await household
          .collection("ledgerTransactions")
          .doc(transactionId)
          .get()
      ).data(),
    ).toMatchObject({
      lifecycleState: "active",
      aggregateVersion: 3,
      merchant: `merchant-${transactionId}`,
      accountingDate: "2026-07-25",
      localTime: "20:30",
      cardDisplay: "target-card",
      cardType: "local_currency",
    });
  }
}

export async function rejectAncestryCycle(database: Firestore) {
  const household = database.collection("households").doc(HOUSEHOLD_ID);
  const batch = database.batch();
  for (const transactionId of ["M", "X"] as const) {
    batch.set(household.collection("ledgerTransactions").doc(transactionId), {
      householdId: HOUSEHOLD_ID,
      transactionType: "expense",
      lifecycleState: "active",
      amountInWon: 1_000,
      merchant: transactionId,
      categoryId: "etc",
      memo: "",
      accountingDate: "2026-07-25",
      localTime: "10:00",
      cardDisplay: "card",
      cardType: "captured",
      aggregateVersion: 1,
      source: "manual",
      originChannel: "web",
      creatorMemberId: actor.actingMemberId,
      cardEvidence: "card",
      captureLineageId: `lineage-${transactionId}`,
      ...(transactionId === "M" ? { mergeLeafIds: ["M"] } : {}),
    });
  }
  await batch.commit();
  const handlers = createLedgerHouseholdCommandHandlers(database);

  await expect(
    execute(
      handlers,
      "ledger.merge-transactions.v1",
      "merge-cycle-integration",
      {
        targetTransactionId: "M",
        sourceTransactionId: "X",
        expectedVersions: { M: 1, X: 1 },
      },
    ),
  ).rejects.toMatchObject({ code: "MERGE_ANCESTRY_CYCLE" });
  expect(
    (
      await household.collection("ledgerTransactions").doc("M").get()
    ).data(),
  ).toMatchObject({ lifecycleState: "active", aggregateVersion: 1 });
  expect(
    await household
      .collection("ledgerTransactions")
      .doc("merged:merge-cycle-integration")
      .get(),
  ).toMatchObject({ exists: false });
}

export async function rejectMissingMergeLeaves(database: Firestore) {
  const household = database.collection("households").doc(HOUSEHOLD_ID);
  await database.collection("expenses").doc("legacy-merged").set({
    householdId: HOUSEHOLD_ID,
    transactionType: "expense",
    lifecycleState: "active",
    amountInWon: 3_000,
    amount: 3_000,
    merchant: "legacy-merged",
    categoryId: "etc",
    category: "etc",
    memo: "",
    accountingDate: "2026-07-25",
    date: "2026-07-25",
    localTime: "10:00",
    time: "10:00",
    cardDisplay: "legacy-card",
    cardType: "captured",
    aggregateVersion: 1,
    source: "legacy",
    originChannel: "web",
    creatorMemberId: actor.actingMemberId,
    captureLineageId: "lineage-legacy-merged",
    mergedFrom: [
      { merchant: "leaf-a", amount: 1_000, category: "etc" },
      { merchant: "leaf-b", amount: 2_000, category: "etc" },
    ],
  });
  const preservedLegacy = (await database.collection("expenses").doc("legacy-merged").get()).data()!;
  await household.collection("ledgerTransactions").doc("legacy-merged").set({ ...preservedLegacy, schemaVersion: 2 });
  await household.collection("ledgerTransactions").doc("source").set({
    householdId: HOUSEHOLD_ID,
    transactionType: "expense",
    lifecycleState: "active",
    amountInWon: 2_000,
    merchant: "source",
    categoryId: "etc",
    memo: "",
    accountingDate: "2026-07-25",
    localTime: "11:00",
    cardDisplay: "source-card",
    cardType: "captured",
    aggregateVersion: 1,
    source: "manual",
    originChannel: "web",
    creatorMemberId: actor.actingMemberId,
    captureLineageId: "lineage-source",
  });
  const handlers = createLedgerHouseholdCommandHandlers(database);

  await expect(
    execute(
      handlers,
      "ledger.merge-transactions.v1",
      "legacy-incomplete-merge-command",
      {
        targetTransactionId: "legacy-merged",
        sourceTransactionId: "source",
        expectedVersions: { "legacy-merged": 1, source: 1 },
      },
    ),
  ).rejects.toMatchObject({ code: "RESTORATION_SNAPSHOT_INCOMPLETE" });
  expect(
    (await database.collection("expenses").doc("legacy-merged").get()).data(),
  ).toEqual(preservedLegacy);
  expect((await household.collection("ledgerTransactions").doc("legacy-merged").get()).data())
    .toMatchObject({ lifecycleState: "active", aggregateVersion: 1 });
  expect(
    (await household.collection("ledgerTransactions").doc("source").get()).data(),
  ).toMatchObject({ lifecycleState: "active", aggregateVersion: 1 });
  expect(
    await household
      .collection("ledgerTransactions")
      .doc("merged:legacy-incomplete-merge-command")
      .get(),
  ).toMatchObject({ exists: false });
}

export async function restoreMigratedSplitLeaf(database: Firestore) {
  const household = database.collection("households").doc(HOUSEHOLD_ID);
  const splitA = {
    householdId: HOUSEHOLD_ID,
    transactionType: "expense",
    lifecycleState: "active",
    amountInWon: 1_000,
    amount: 1_000,
    merchant: "split-A",
    categoryId: "food",
    category: "food",
    memo: "memo-A",
    accountingDate: "2026-07-25",
    date: "2026-07-25",
    localTime: "12:00",
    time: "12:00",
    cardDisplay: "split-card-A",
    cardLastFour: "split-card-A",
    cardType: "captured",
    aggregateVersion: 1,
    source: "android-notification",
    originChannel: "android",
    creatorMemberId: actor.actingMemberId,
    captureLineageId: "lineage-split-A",
    splitGroupId: "split-group-A",
    splitIndex: 1,
    splitTotal: 3,
    splitOriginalId: "split-original-A",
    derivedFromTransactionId: "split-original-A",
    schemaVersion: 1,
  };
  const splitB = {
    ...splitA,
    amountInWon: 2_000,
    amount: 2_000,
    merchant: "split-B",
    memo: "memo-B",
    cardDisplay: "split-card-B",
    cardLastFour: "split-card-B",
    captureLineageId: "lineage-split-B",
    splitGroupId: "split-group-B",
    splitIndex: 2,
    splitTotal: 4,
    splitOriginalId: "split-original-B",
    derivedFromTransactionId: "split-original-B",
  };
  await database.collection("expenses").doc("split-A").set(splitA);
  await database.collection("expenses").doc("split-B").set(splitB);
  await household.collection("ledgerTransactions").doc("split-A").set({ ...splitA, schemaVersion: 2 });
  await household
    .collection("ledgerTransactions")
    .doc("split-B")
    .set({ ...splitB, schemaVersion: 2 });
  // 보존용 원본이 뒤처져 있어도 현재 구조를 덮어쓰거나 재활성화하지 않습니다.
  await database.collection("expenses").doc("split-B").update({ splitTotal: 99 });
  const handlers = createLedgerHouseholdCommandHandlers(database);

  const merged = (await execute(
    handlers,
    "ledger.merge-transactions.v1",
    "merge-legacy-split-leaves",
    {
      targetTransactionId: "split-A",
      sourceTransactionId: "split-B",
      expectedVersions: { "split-A": 1, "split-B": 1 },
    },
  )) as { transactionId: string };
  expect(
    (
      await household
        .collection("ledgerTransactions")
        .doc(merged.transactionId)
        .get()
    ).data(),
  ).toMatchObject({
    splitGroupId: "split-group-A",
    splitIndex: 1,
    splitTotal: 3,
    splitOriginalId: "split-original-A",
    derivedFromTransactionId: "split-original-A",
  });

  const restored = (await execute(
    handlers,
    "ledger.unmerge-transaction.v1",
    "unmerge-legacy-split-leaves",
    { transactionId: merged.transactionId, expectedVersion: 1 },
  )) as { transactionIds: string[] };
  expect(restored.transactionIds).toEqual(["split-A", "split-B"]);
  for (const [transactionId, metadata] of [
    [
      "split-A",
      {
        splitGroupId: "split-group-A",
        splitIndex: 1,
        splitTotal: 3,
        splitOriginalId: "split-original-A",
        derivedFromTransactionId: "split-original-A",
      },
    ],
    [
      "split-B",
      {
        splitGroupId: "split-group-B",
        splitIndex: 2,
        splitTotal: 4,
        splitOriginalId: "split-original-B",
        derivedFromTransactionId: "split-original-B",
      },
    ],
  ] as const) {
    expect(
      (
        await household
          .collection("ledgerTransactions")
          .doc(transactionId)
          .get()
      ).data(),
    ).toMatchObject({
      lifecycleState: "active",
      aggregateVersion: 3,
      ...metadata,
    });
    expect(
      (await database.collection("expenses").doc(transactionId).get()).data(),
    ).toMatchObject({
      lifecycleState: "active",
      aggregateVersion: 1,
      ...metadata,
      ...(transactionId === "split-B" ? { splitTotal: 99 } : {}),
    });
  }
}
