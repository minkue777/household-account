import { DocumentReference, Query, Transaction, type Firestore } from "firebase-admin/firestore";
import { expect, vi } from "vitest";
import { categoryCatalogDocument } from "../../../support/category-catalog-document";
import { createLedgerHouseholdCommandHandlers } from "../../../../src/bootstrap/commands/ledgerHouseholdCommandHandlers";
import { FirebaseLedgerTransactionReader } from "../../../../src/adapters/firebase/ledger/firebaseLedgerCommandRepository";
import { actor, execute, HOUSEHOLD_ID } from "./commandFixture";

async function observeReads<T>(action: () => Promise<T>) {
  const reads = [vi.spyOn(Transaction.prototype, "get"), vi.spyOn(Query.prototype, "get"), vi.spyOn(DocumentReference.prototype, "get")];
  try {
    const value = await action();
    const snapshots = await Promise.all(reads.flatMap(read => read.mock.results.filter(result => result.type === "return").map(result => result.value)));
    const paths: string[] = snapshots.flatMap(snapshot => {
      if ("docs" in snapshot) return snapshot.docs.map((doc: { ref: { path: string } }) => doc.ref.path);
      if ("ref" in snapshot) return [snapshot.ref.path];
      throw new Error("UNEXPECTED_AGGREGATE_READ");
    });
    return { value, paths };
  } finally { reads.forEach(read => read.mockRestore()); }
}

export async function readManualCardDisplay(database: Firestore) {
  await database.collection("households").doc(HOUSEHOLD_ID).collection("categoryCatalog").doc("current")
    .set(categoryCatalogDocument(HOUSEHOLD_ID, [{ categoryId: "food", name: "식비" }]));
  const handlers = createLedgerHouseholdCommandHandlers(database);
  const result = (await execute(
    handlers,
    "ledger.record-manual-transaction.v1",
    "manual-card-display-1",
    {
      transactionType: "expense",
      merchant: "수동 가맹점",
      amountInWon: 10_000,
      categoryId: "food",
      accountingDate: "2026-07-22",
    },
  )) as { transactionId: string };

  const canonical = await database
    .collection("households")
    .doc(HOUSEHOLD_ID)
    .collection("ledgerTransactions")
    .doc(result.transactionId)
    .get();
  const legacy = await database.collection("expenses").doc(result.transactionId).get();

  expect(canonical.data()).toMatchObject({ source: "manual", cardType: "manual", cardDisplay: "수동" });
  expect(await new FirebaseLedgerTransactionReader(database, HOUSEHOLD_ID).findTransaction(result.transactionId))
    .toMatchObject({ kind: "ready", value: { source: "manual", cardType: "manual", cardDisplay: "수동" } });
  expect(legacy.exists).toBe(false);
}

export async function preserveLocalCurrencyType(database: Firestore) {
  const transactionId = "local-currency-update";
  const source = {
    householdId: HOUSEHOLD_ID,
    transactionType: "expense",
    lifecycleState: "active",
    amountInWon: 12_000,
    accountingDate: "2026-07-22",
    localTime: "12:34",
    merchant: "지역화폐 가맹점",
    categoryId: "etc",
    memo: "수정 전",
    cardType: "captured",
    cardDisplay: "경기지역화폐",
    creatorMemberId: actor.actingMemberId,
    source: "android-notification",
    originChannel: "android",
    localCurrencyType: "gyeonggi",
    aggregateVersion: 1,
  };
  await database
    .collection("households")
    .doc(HOUSEHOLD_ID)
    .collection("ledgerTransactions")
    .doc(transactionId)
    .set(source);

  const result = (await execute(
    createLedgerHouseholdCommandHandlers(database),
    "ledger.update-transaction.v1",
    "local-currency-update-command",
    {
      transactionId,
      expectedVersion: 1,
      patch: { memo: "수정 후" },
    },
  )) as Record<string, unknown>;

  expect(result).toMatchObject({
    transactionId,
    memo: "수정 후",
    localCurrencyType: "gyeonggi",
    aggregateVersion: 2,
  });
  expect(
    (
      await database
        .collection("households")
        .doc(HOUSEHOLD_ID)
        .collection("ledgerTransactions")
        .doc(transactionId)
        .get()
    ).data(),
  ).toMatchObject({ localCurrencyType: "gyeonggi", memo: "수정 후" });
  expect(
    (await database.collection("expenses").doc(transactionId).get()).exists,
  ).toBe(false);
}

export async function limitCategoryReads(database: Firestore) {
  const handlers = createLedgerHouseholdCommandHandlers(database);
  const catalog = database.doc(`households/${HOUSEHOLD_ID}/categoryCatalog/current`);
  await catalog.set(categoryCatalogDocument(HOUSEHOLD_ID, [{ categoryId: "food", name: "식비" }]));
  const created = await execute(handlers, "ledger.record-manual-transaction.v1", "lookup-seed", {
    transactionType: "expense", merchant: "식당", amountInWon: 1000, categoryId: "food", accountingDate: "2026-07-22",
  }) as { transactionId: string };
  const reference = database.doc(`households/${HOUSEHOLD_ID}/ledgerTransactions/${created.transactionId}`);
  for (const [name, id, payload] of [
    ["ledger.update-transaction.v1", "lookup-memo", { transactionId: created.transactionId, expectedVersion: 1, patch: { memo: "수정" } }],
    ["ledger.request-notification.v1", "lookup-notify", { transactionId: created.transactionId, expectedVersion: 2 }],
    ["ledger.delete-transaction.v1", "lookup-delete", { transactionId: created.transactionId, expectedVersion: 3 }],
  ] as const) {
    const observed = await observeReads(() => execute(handlers, name, id, payload));
    expect(observed.paths).toContain(reference.path);
    expect(observed.paths).not.toContain(catalog.path);
    const after = await reference.get();
    expect(after.data()).toMatchObject({ memo: "수정", lifecycleState: id === "lookup-delete" ? "deleted" : "active" });
  }
  const created2 = await execute(handlers, "ledger.record-manual-transaction.v1", "lookup-seed-2", {
    transactionType: "expense", merchant: "식당2", amountInWon: 2000, categoryId: "food", accountingDate: "2026-07-22",
  }) as { transactionId: string };
  const changed = await observeReads(() => execute(handlers, "ledger.update-transaction.v1", "lookup-category", {
    transactionId: created2.transactionId, expectedVersion: 1, patch: { categoryId: "food" },
  }));
  expect(changed.paths).toContain(catalog.path);
  expect(changed.value).toMatchObject({ categoryId: "food", aggregateVersion: 2 });
  await expect(execute(handlers, "ledger.update-transaction.v1", "lookup-stale", {
    transactionId: created2.transactionId, expectedVersion: 1, patch: { memo: "실패" },
  })).rejects.toMatchObject({ code: "VERSION_MISMATCH" });
}

export async function limitMonthlySplitReads(database: Firestore) {
  const household = database.collection("households").doc(HOUSEHOLD_ID);
  const canonical = household.collection("ledgerTransactions");
  const seed = database.batch();
  for (let index = 0; index < 260; index += 1) {
    seed.set(canonical.doc(`unrelated-${index}`), {
      householdId: HOUSEHOLD_ID,
      transactionType: "expense",
      lifecycleState: "active",
      amountInWon: 1_000 + index,
      accountingDate: "2026-07-01",
      merchant: `무관 거래 ${index}`,
      categoryId: "etc",
      memo: "",
      cardType: "manual",
      cardDisplay: "수동",
      creatorMemberId: actor.actingMemberId,
      source: "manual",
      originChannel: "web",
      aggregateVersion: 1,
    });
  }
  seed.set(canonical.doc("forest"), {
    householdId: HOUSEHOLD_ID,
    transactionType: "expense",
    lifecycleState: "active",
    amountInWon: 20_000,
    accountingDate: "2026-07-28",
    merchant: "포레스트",
    categoryId: "etc",
    memo: "",
    cardType: "captured",
    cardDisplay: "국민(0027)",
    creatorMemberId: actor.actingMemberId,
    source: "notification",
    originChannel: "android",
    localCurrencyType: "gyeonggi",
    aggregateVersion: 1,
  });
  await seed.commit();
  const beforeUnrelated = (await canonical.get()).docs.filter(doc => doc.id.startsWith("unrelated-"));

  const handlers = createLedgerHouseholdCommandHandlers(database);
  const observed = await observeReads(() => execute(
    handlers,
    "ledger.split-existing-transaction-monthly.v1",
    "forest-split-2",
    { transactionId: "forest", expectedVersion: 1, months: 2 },
  ));
  const split = observed.value as { transactionIds: string[]; splitGroupId: string };

  expect(split.transactionIds).toHaveLength(2);
  expect((await canonical.doc("forest").get()).data()).toMatchObject({
    lifecycleState: "superseded",
    aggregateVersion: 2,
  });
  const parts = await Promise.all(
    split.transactionIds.map((transactionId) => canonical.doc(transactionId).get()),
  );
  expect(parts.every((part) => part.exists)).toBe(true);
  expect(parts.map((part) => part.data()?.localCurrencyType)).toEqual([
    "gyeonggi",
    "gyeonggi",
  ]);

  await execute(
    handlers,
    "ledger.cancel-monthly-split.v1",
    "forest-collapse",
    {
      splitGroupId: split.splitGroupId,
      expectedVersions: Object.fromEntries(
        parts.map((part) => [part.id, part.data()?.aggregateVersion]),
      ),
    },
  );

  expect((await canonical.doc("forest").get()).data()).toMatchObject({
    lifecycleState: "active",
    aggregateVersion: 3,
    merchant: "포레스트",
    amountInWon: 20_000,
    localCurrencyType: "gyeonggi",
  });
  for (const transactionId of split.transactionIds) {
    expect((await canonical.doc(transactionId).get()).exists).toBe(false);
    expect(
      (await database.collection("expenses").doc(transactionId).get()).exists,
    ).toBe(false);
  }
  expect((await canonical.doc("unrelated-259").get()).data()).toMatchObject({
    aggregateVersion: 1,
    merchant: "무관 거래 259",
  });
  expect(observed.paths.some(path => path.startsWith(canonical.path + "/"))).toBe(true);
  expect(observed.paths.filter(path => path.startsWith(canonical.path + "/unrelated-"))).toEqual([]);
  const afterUnrelated = await database.getAll(...beforeUnrelated.map(doc => doc.ref));
  expect(afterUnrelated.every((doc, index) => doc.updateTime?.isEqual(beforeUnrelated[index].updateTime!))).toBe(true);
}

export async function limitItemSplitReads(database: Firestore) {
  await database.collection("households").doc(HOUSEHOLD_ID).collection("categoryCatalog").doc("current")
    .set(categoryCatalogDocument(HOUSEHOLD_ID, [{ categoryId: "food", name: "식비" }]));
  const household = database.collection("households").doc(HOUSEHOLD_ID);
  const canonical = household.collection("ledgerTransactions");
  const seed = database.batch();
  for (let index = 0; index < 260; index += 1) {
    seed.set(canonical.doc(`unrelated-item-${index}`), {
      householdId: HOUSEHOLD_ID,
      transactionType: "expense",
      lifecycleState: "active",
      amountInWon: 1_000 + index,
      accountingDate: "2026-07-01",
      localTime: "10:00",
      merchant: `무관 항목 ${index}`,
      categoryId: "food",
      memo: "",
      cardType: "manual",
      cardDisplay: "수동",
      creatorMemberId: actor.actingMemberId,
      source: "manual",
      originChannel: "web",
      aggregateVersion: 1,
    });
  }
  seed.set(canonical.doc("item-split-source"), {
    householdId: HOUSEHOLD_ID,
    transactionType: "expense",
    lifecycleState: "active",
    amountInWon: 20_000,
    accountingDate: "2026-07-28",
    localTime: "14:00",
    merchant: "나누기 원본",
    categoryId: "food",
    memo: "",
    cardType: "captured",
    cardDisplay: "국민(0027)",
    creatorMemberId: actor.actingMemberId,
    source: "notification",
    originChannel: "android",
    localCurrencyType: "gyeonggi",
    aggregateVersion: 1,
  });
  await seed.commit();
  const beforeUnrelated = (await canonical.get()).docs.filter(doc => doc.id.startsWith("unrelated-item-"));

  const observed = await observeReads(() => execute(
    createLedgerHouseholdCommandHandlers(database),
    "ledger.split-transaction.v1",
    "item-split-large-ledger",
    {
      transactionId: "item-split-source",
      expectedVersion: 1,
      items: [
        {
          merchant: "첫 번째 항목",
          amountInWon: 12_000,
          categoryId: "food",
          memo: "",
        },
        {
          merchant: "두 번째 항목",
          amountInWon: 8_000,
          categoryId: "food",
          memo: "",
        },
      ],
    },
  ));
  const result = observed.value as { transactionIds: string[] };

  expect(result.transactionIds).toHaveLength(2);
  expect((await canonical.doc("item-split-source").get()).data()).toMatchObject({
    lifecycleState: "superseded",
    aggregateVersion: 2,
  });
  expect((await canonical.doc(result.transactionIds[0]).get()).data()).toMatchObject({
    merchant: "첫 번째 항목",
    amountInWon: 12_000,
    derivedFromTransactionId: "item-split-source",
    localCurrencyType: "gyeonggi",
  });
  expect((await canonical.doc(result.transactionIds[1]).get()).data()).toMatchObject({
    merchant: "두 번째 항목",
    amountInWon: 8_000,
    derivedFromTransactionId: "item-split-source",
    localCurrencyType: "gyeonggi",
  });
  expect((await canonical.doc("unrelated-item-259").get()).data()).toMatchObject({
    aggregateVersion: 1,
    merchant: "무관 항목 259",
  });
  expect(observed.paths.some(path => path.startsWith(canonical.path + "/"))).toBe(true);
  expect(observed.paths.filter(path => path.startsWith(canonical.path + "/unrelated-item-"))).toEqual([]);
  const afterUnrelated = await database.getAll(...beforeUnrelated.map(doc => doc.ref));
  expect(afterUnrelated.every((doc, index) => doc.updateTime?.isEqual(beforeUnrelated[index].updateTime!))).toBe(true);
}
