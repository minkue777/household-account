import type { Firestore } from "firebase-admin/firestore";
import { expect, vi } from "vitest";
import { categoryCatalogDocument } from "../../../support/category-catalog-document";
import { createLedgerHouseholdCommandHandlers } from "../../../../src/bootstrap/commands/ledgerHouseholdCommandHandlers";
import { FirebaseItemSplitStore } from "../../../../src/adapters/firebase/ledger/firebaseItemSplitStore";
import { FirebaseLedgerCommandRepository } from "../../../../src/adapters/firebase/ledger/firebaseLedgerCommandRepository";
import { execute, HOUSEHOLD_ID } from "./commandFixture";

async function tagFixture(database: Firestore) {
  const household = database.collection("households").doc(HOUSEHOLD_ID);
  await household.collection("categoryCatalog").doc("current")
    .set(categoryCatalogDocument(HOUSEHOLD_ID, [{ categoryId: "food", name: "식비" }]));
  const handlers = createLedgerHouseholdCommandHandlers(database);
  const run = (command: string, commandId: string, payload: Record<string, unknown>) =>
    execute(handlers, command, commandId, payload);
  const record = async (commandId: string, tags?: string[]) => run(
    "ledger.record-manual-transaction.v1", commandId,
    { transactionType: "expense", merchant: "부산 식당", amountInWon: 12_000,
      categoryId: "food", accountingDate: "2026-09-18", ...(tags === undefined ? {} : { tags }) },
  ) as Promise<{ transactionId: string; aggregateVersion: number; tags: string[] }>;
  const canonical = household.collection("ledgerTransactions");
  const read = async (transactionId: string) => (await canonical.doc(transactionId).get()).data();
  return { run, record, read, canonical };
}

export async function preserveLongCommandIds(database: Firestore) {
  const { record, canonical } = await tagFixture(database);
  const prefix = "x".repeat(60);
  const originalCommand = prefix + "-legacy";
  const oldId = "ledger-" + Buffer.from(prefix, "utf8").toString("base64url");
  await canonical.doc(oldId).set({ householdId: HOUSEHOLD_ID, amountInWon: 12_000 });
  // 최초 요청의 receipt가 만료된 구형 데이터입니다.
  await expect(record(originalCommand)).rejects.toMatchObject({ code: "LEGACY_TRANSACTION_ID_IN_USE" });
  await database.collection("outboxEvents").doc("old-creation").set({
    householdId: HOUSEHOLD_ID, aggregateId: oldId, eventType: "TransactionRecorded", causationId: originalCommand,
  });
  const first = await record(prefix + "-one");
  const second = await record(prefix + "-two");
  expect(first.transactionId).not.toBe(second.transactionId);
  expect(await record(prefix + "-two")).toEqual(second);
  await expect(record(originalCommand)).rejects.toMatchObject({ code: "LEGACY_TRANSACTION_ID_IN_USE" });
  expect((await canonical.get()).docs.map(doc => doc.id).sort()).toEqual([oldId, first.transactionId, second.transactionId].sort());
}

export async function raceUpdateAndSplit(database: Firestore, winner: "update" | "split") {
  const { run, record, read, canonical } = await tagFixture(database);
  const original = await record("race-source", ["여행"]);
  const update = () => run("ledger.update-transaction.v1", "race-update", {
    transactionId: original.transactionId, expectedVersion: 1, patch: { memo: "수정한 메모" },
  });
  const split = () => run("ledger.split-transaction.v1", "race-split", {
    transactionId: original.transactionId, expectedVersion: 1,
    operation: { kind: "items", items: [
      { merchant: "식사", amountInWon: 6000, categoryId: "food", memo: "" },
      { merchant: "간식", amountInWon: 6000, categoryId: "food", memo: "" },
    ] },
  });
  let signalRead!: () => void;
  let release!: () => void;
  const readCompleted = new Promise<void>(resolve => { signalRead = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  // 실제 SDK 조회 결과를 보존한 채 패자의 저장만 늦춰 두 명령이 version 1을 읽게 합니다.
  const findTransaction = FirebaseLedgerCommandRepository.prototype.findTransaction;
  const load = FirebaseItemSplitStore.prototype.load;
  const heldRead = winner === "update"
    ? vi.spyOn(FirebaseItemSplitStore.prototype, "load").mockImplementation(async function (this: FirebaseItemSplitStore, input) {
      const result = await load.call(this, input);
      signalRead(); await released;
      return result;
    })
    : vi.spyOn(FirebaseLedgerCommandRepository.prototype, "findTransaction").mockImplementation(async function (this: FirebaseLedgerCommandRepository, id) {
      const result = await findTransaction.call(this, id);
      signalRead(); await released;
      return result;
    });
  const loser = (winner === "update" ? split() : update()).then(
    value => ({ value }), error => ({ error }),
  );
  try {
    await Promise.race([readCompleted, loser.then(result => {
      if ("error" in result && result.error instanceof Error) throw result.error;
      throw new Error(`경합 대상 명령이 실제 조회 gate에 도달하기 전에 종료됐습니다: ${JSON.stringify(result)}`);
    })]);
    const result = await (winner === "update" ? update() : split());
    release();
    expect(await loser).toMatchObject({ error: { code: "LEDGER_CONCURRENT_WRITE" } });
    const transactions = await canonical.get();
    const parent = await read(original.transactionId);
    expect(parent).toMatchObject({ aggregateVersion: 2, tags: ["여행"] });
    if (winner === "update") {
      expect(transactions.docs).toHaveLength(1);
      expect(parent).toMatchObject({ lifecycleState: "active", memo: "수정한 메모" });
    } else {
      expect(transactions.docs).toHaveLength(3);
      expect(parent).toMatchObject({ lifecycleState: "superseded", memo: "" });
      expect(result).toMatchObject({ transactionIds: expect.arrayContaining(transactions.docs.filter(doc => doc.id !== original.transactionId).map(doc => doc.id)) });
      expect(transactions.docs.filter(doc => doc.id !== original.transactionId).map(doc => doc.data())).toEqual([
        expect.objectContaining({ amountInWon: 6000, tags: ["여행"], aggregateVersion: 1, lifecycleState: "active" }),
        expect.objectContaining({ amountInWon: 6000, tags: ["여행"], aggregateVersion: 1, lifecycleState: "active" }),
      ]);
    }
    const receipts = (await database.collectionGroup("receipts").get()).docs
      .filter(doc => doc.data().commandId === "race-update" || doc.data().operationKey === "race-split");
    expect(receipts).toHaveLength(1);
    expect(receipts[0].data()).toMatchObject(winner === "update" ? { commandId: "race-update" } : { operationKey: "race-split" });
    const events = (await database.collection("outboxEvents").get()).docs
      .filter(doc => ["race-update", "race-split"].includes(doc.data().correlationId));
    expect(events).toHaveLength(winner === "update" ? 1 : 3);
    expect(events.every(doc => doc.data().correlationId === `race-${winner}`)).toBe(true);
  } finally {
    release();
    await loser;
    heldRead.mockRestore();
  }
}

export async function editExpenseTags(database: Firestore) {
  const { run, record, read, canonical } = await tagFixture(database);
  const created = await record("tag-create", [" #2026부산여행 ", "2026부산여행", "가족"]);
  expect(created.tags).toEqual(["2026부산여행", "가족"]);
  expect((await read(created.transactionId))?.tags).toEqual(created.tags);
  const legacyEdit = await run("ledger.update-transaction.v1", "tag-legacy-edit", {
    transactionId: created.transactionId, expectedVersion: 1, patch: { memo: "점심" },
  });
  expect(legacyEdit).toMatchObject({ tags: created.tags, aggregateVersion: 2 });
  expect((await read(created.transactionId))?.tags).toEqual(created.tags);
  await run("ledger.update-transaction.v1", "tag-replace", {
    transactionId: created.transactionId, expectedVersion: 2, patch: { tags: ["#2026서울여행"] },
  });
  expect((await read(created.transactionId))?.tags).toEqual(["2026서울여행"]);
  await expect(run("ledger.update-transaction.v1", "tag-invalid-edit", {
    transactionId: created.transactionId, expectedVersion: 3, patch: { tags: "잘못된 값", memo: "저장 금지" },
  })).rejects.toMatchObject({ code: "TAGS_INVALID" });
  expect(await read(created.transactionId)).toMatchObject({ tags: ["2026서울여행"], memo: "점심", aggregateVersion: 3 });
  await run("ledger.update-transaction.v1", "tag-clear", {
    transactionId: created.transactionId, expectedVersion: 3, patch: { tags: [] },
  });
  expect((await read(created.transactionId))?.tags).toEqual([]);
  const legacy = await record("tag-legacy-create");
  const legacyData = (await read(legacy.transactionId))!;
  delete legacyData.tags;
  await canonical.doc(legacy.transactionId).set(legacyData);
  expect(await run("ledger.update-transaction.v1", "tag-pre-feature-edit", {
    transactionId: legacy.transactionId, expectedVersion: 1, patch: { memo: "태그 도입 전 거래" },
  })).toMatchObject({ tags: [], memo: "태그 도입 전 거래" });
  const overLimitTags = [...Array.from({ length: 11 }, (_, index) => `기존 행사${index}`), "가".repeat(31)];
  await canonical.doc(legacy.transactionId).set({ tags: overLimitTags }, { merge: true });
  expect(await run("ledger.update-transaction.v1", "tag-preserve-stored-limits", {
    transactionId: legacy.transactionId, expectedVersion: 2, patch: { memo: "기존 태그 보존" },
  })).toMatchObject({ tags: overLimitTags, aggregateVersion: 3 });
  expect((await read(legacy.transactionId))?.tags).toEqual(overLimitTags);
}

export async function restoreItemSplitTags(database: Firestore) {
  const { run, record, read } = await tagFixture(database);
  const original = await record("tag-item-source", ["2026부산여행"]);
  const split = await run("ledger.split-transaction.v1", "tag-item-split", {
    transactionId: original.transactionId, expectedVersion: 1,
    operation: { kind: "items",
      baseDraft: { merchant: "부산 식당", amountInWon: 12_000, categoryId: "food", memo: "수정 메모" },
      items: [
        { merchant: "식사", amountInWon: 6_000, categoryId: "food", memo: "" },
        { merchant: "간식", amountInWon: 3_000, categoryId: "food", memo: "", tags: ["#간식"] },
        { merchant: "별도 지출", amountInWon: 3_000, categoryId: "food", memo: "", tags: [] },
      ],
    },
  }) as { transactionIds: string[] };
  expect((await read(split.transactionIds[0]))?.tags).toEqual(["2026부산여행"]);
  expect((await read(split.transactionIds[1]))?.tags).toEqual(["간식"]);
  expect((await read(split.transactionIds[2]))?.tags).toEqual([]);
  await run("ledger.restore-item-split.v1", "tag-item-restore", {
    sourceId: original.transactionId,
    expectedVersions: Object.fromEntries(split.transactionIds.map((id) => [id, 1])),
  });
  expect(await read(original.transactionId)).toMatchObject({ tags: ["2026부산여행"], lifecycleState: "active" });
}

export async function restoreMonthlySplitTags(database: Firestore) {
  const { run, record, read, canonical } = await tagFixture(database);
  const original = await record("tag-monthly-source", ["2026부산여행"]);
  const split = await run("ledger.split-existing-transaction-monthly.v1", "tag-monthly-split", {
    transactionId: original.transactionId, expectedVersion: 1, months: 2,
  }) as { transactionIds: string[]; splitGroupId: string };
  for (const id of split.transactionIds) expect((await read(id))?.tags).toEqual(["2026부산여행"]);
  await run("ledger.reconfigure-monthly-split.v1", "tag-monthly-reconfigure", {
    splitGroupId: split.splitGroupId, months: 3,
    expectedVersions: Object.fromEntries(split.transactionIds.map((id) => [id, 1])),
  });
  const parts = (await canonical.where("splitGroupId", "==", split.splitGroupId).get()).docs;
  expect(parts).toHaveLength(3);
  for (const part of parts) expect(part.data().tags).toEqual(["2026부산여행"]);
  await run("ledger.cancel-monthly-split.v1", "tag-monthly-collapse", {
    splitGroupId: split.splitGroupId,
    expectedVersions: Object.fromEntries(parts.map((part) => [part.id, part.data().aggregateVersion])),
  });
  expect(await read(original.transactionId)).toMatchObject({ tags: ["2026부산여행"], lifecycleState: "active" });
  const manual = await run("ledger.record-manual-monthly-split.v1", "tag-monthly-new", {
    transactionType: "expense", merchant: "숙소", amountInWon: 120_000, categoryId: "food",
    accountingDate: "2026-09-18", months: 2, tags: ["#2026부산여행"],
  }) as { transactionIds: string[] };
  for (const id of manual.transactionIds) expect((await read(id))?.tags).toEqual(["2026부산여행"]);
}

export async function restoreMergedTags(database: Firestore) {
  const { run, record, read } = await tagFixture(database);
  const first = await record("tag-merge-first", ["2026부산여행", "가족"]);
  const second = await record("tag-merge-second", ["2026부산여행", "친구"]);
  const merged = await run("ledger.merge-transactions.v1", "tag-merge", {
    targetTransactionId: first.transactionId, sourceTransactionId: second.transactionId,
    expectedVersions: { [first.transactionId]: 1, [second.transactionId]: 1 },
  }) as { transactionId: string; transaction: { tags: string[] } };
  expect(merged.transaction.tags).toEqual(["2026부산여행", "가족", "친구"]);
  expect((await read(merged.transactionId))?.tags).toEqual(merged.transaction.tags);
  await run("ledger.unmerge-transaction.v1", "tag-unmerge", { transactionId: merged.transactionId, expectedVersion: 1 });
  expect(await read(first.transactionId)).toMatchObject({ tags: first.tags, lifecycleState: "active" });
  expect(await read(second.transactionId)).toMatchObject({ tags: second.tags, lifecycleState: "active" });
}

export async function rejectTagOverflow(database: Firestore) {
  const { run, record, read } = await tagFixture(database);
  const first = await record("tag-limit-first", Array.from({ length: 10 }, (_, index) => `행사${index}`));
  const second = await record("tag-limit-second", ["추가 행사"]);
  await expect(run("ledger.merge-transactions.v1", "tag-limit-merge", {
    targetTransactionId: first.transactionId, sourceTransactionId: second.transactionId,
    expectedVersions: { [first.transactionId]: 1, [second.transactionId]: 1 },
  })).rejects.toMatchObject({ code: "TOO_MANY_TAGS" });
  expect(await read(first.transactionId)).toMatchObject({ tags: first.tags, lifecycleState: "active", aggregateVersion: 1 });
  expect(await read(second.transactionId)).toMatchObject({ tags: second.tags, lifecycleState: "active", aggregateVersion: 1 });
}
