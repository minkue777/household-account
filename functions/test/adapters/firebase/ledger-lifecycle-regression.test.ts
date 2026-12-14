import { categoryCatalogDocument } from '../../support/category-catalog-document';
import type { Firestore } from "firebase-admin/firestore";
import { describe, expect, it } from "vitest";

import { createLedgerHouseholdCommandHandlers } from "../../../src/bootstrap/commands/ledgerHouseholdCommandHandlers";
import type { HouseholdCommandExecutionContext } from "../../../src/bootstrap/commands/householdCommand";
import { InMemoryFirestore } from "../../support/in-memory-firestore";
import { seedLedgerWriter } from "../../support/ledger-writer";

const householdId = "lifecycle-regression";
const now = "2026-09-06T10:00:00.000Z";
const canonical = (id: string) => `households/${householdId}/ledgerTransactions/${id}`;

function seed(database: InMemoryFirestore, lifecycleState = "active") {
  seedLedgerWriter(database, householdId);
  database.seed(canonical("captured"), {
    householdId, transactionType: "expense", lifecycleState, aggregateVersion: 2,
    merchant: "가맹점", amountInWon: 10000, accountingDate: "2026-09-06",
    categoryId: "etc", memo: "원본 메모", cardType: "captured", cardDisplay: "현대1234",
    cardEvidence: "현대카드|1234", captureLineageId: "capture-original",
    localTime: "12:34", source: "notification", originChannel: "android", creatorMemberId: "member",
  });
}

function execute(database: InMemoryFirestore, command: string, payload: Record<string, unknown>, commandId = command) {
  const context: HouseholdCommandExecutionContext = {
    principalUid: "uid", requestedAt: now,
    actor: { principalUid: "uid", householdId, actingMemberId: "member", capabilities: ["household.read", "household.write"] },
    envelope: { contractVersion: "household-command.v1", command, commandId, idempotencyKey: commandId, householdId, payload },
  };
  return createLedgerHouseholdCommandHandlers(database as unknown as Firestore).get(command)!.execute(context);
}

describe("Ledger command lifecycle regressions", () => {
  it("월별 분할의 회차를 변경하고 취소하면 원거래만 복원합니다", async () => {
    const database = new InMemoryFirestore();
    seed(database);
    const split = await execute(database, "ledger.split-existing-transaction-monthly.v1", {
      transactionId: "captured", expectedVersion: 2, months: 2,
    }, "split") as { transactionIds: string[]; splitGroupId: string };
    expect(split.splitGroupId).toBe("monthly-group:split");
    const splitGroupId = split.splitGroupId;
    await expect(execute(database, "ledger.reconfigure-monthly-split.v1", {
      splitGroupId, months: 3,
      expectedVersions: Object.fromEntries(split.transactionIds.map(id => [id, 1])),
    })).resolves.toEqual({ splitGroupId });
    const parts = database.documentsInCollection(`households/${householdId}/ledgerTransactions`)
      .filter(({ value }) => value.splitGroupId === splitGroupId);
    expect(parts).toHaveLength(3);
    const expectedVersions = Object.fromEntries(parts.map(({ path, value }) =>
      [path.split("/").at(-1), value.aggregateVersion],
    ));
    await expect(execute(database, "ledger.cancel-monthly-split.v1", {
      splitGroupId, expectedVersions,
    })).resolves.toEqual({});
    expect(database.paths(`households/${householdId}/ledgerTransactions/`)).toEqual([canonical("captured")]);
    expect(database.document(canonical("captured"))).toMatchObject({
      lifecycleState: "active", amountInWon: 10000, captureLineageId: "capture-original",
    });
  });

  it("병합 응답을 재생하고 병합을 해제하면 각 원거래의 금액을 복원합니다", async () => {
    const database = Object.assign(new InMemoryFirestore(), {
      getAll: (...refs: FirebaseFirestore.DocumentReference[]) => Promise.all(refs.map(ref => ref.get())),
    });
    seed(database);
    database.seed(canonical("other"), {
      ...database.document(canonical("captured")), merchant: "다른 매장", amountInWon: 3000,
      captureLineageId: "capture-other",
    });
    const payload = {
      targetTransactionId: "captured", sourceTransactionId: "other",
      expectedVersions: { captured: 2, other: 2 },
    };
    const merged = await execute(database, "ledger.merge-transactions.v1", payload, "merge");
    expect(merged).toMatchObject({
      transactionId: "merged:merge",
      transaction: { householdId, amountInWon: 13000, mergeLeafIds: ["captured", "other"] },
    });
    await expect(execute(database, "ledger.merge-transactions.v1", payload, "merge")).resolves.toEqual(merged);
    await expect(execute(database, "ledger.unmerge-transaction.v1", {
      transactionId: "merged:merge", expectedVersion: 1,
    })).resolves.toEqual({ transactionIds: ["captured", "other"] });
    expect(database.document(canonical("captured"))).toMatchObject({ amountInWon: 10000, lifecycleState: "active" });
    expect(database.document(canonical("other"))).toMatchObject({ amountInWon: 3000, lifecycleState: "active" });
  });

  it("restores an item split through the registered production handler", async () => {
    const database = new InMemoryFirestore();
    seed(database);
    database.seed(`households/${householdId}/categoryCatalog/current`, categoryCatalogDocument(householdId, [{ categoryId: "etc" }]));
    const split = await execute(database, "ledger.split-transaction.v1", { transactionId: "captured", expectedVersion: 2, items: [{ merchant: "A", amountInWon: 4000, categoryId: "etc" }, { merchant: "B", amountInWon: 6000, categoryId: "etc" }] }) as { transactionIds: string[] };
    const result = await execute(database, "ledger.restore-item-split.v1", { sourceId: "captured", expectedVersions: Object.fromEntries(split.transactionIds.map(id => [id, 1])) });
    expect(result).toEqual({ transactionId: "captured" });
    expect(database.document(canonical("captured"))).toMatchObject({ lifecycleState: "active", amountInWon: 10000, captureLineageId: "capture-original", aggregateVersion: 4 });
    for (const id of split.transactionIds) expect(database.document(canonical(id))).toBeUndefined();
  });

  it.each(["ledger.update-transaction.v1", "ledger.delete-transaction.v1", "ledger.request-notification.v1"])("rejects %s for a superseded original without resurrecting it", async (command) => {
    const database = new InMemoryFirestore();
    seed(database, "superseded");
    await expect(execute(database, command, { transactionId: "captured", expectedVersion: 2, patch: { memo: "수정" } })).rejects.toThrow();
    expect(database.document(canonical("captured"))).toMatchObject({ lifecycleState: "superseded", aggregateVersion: 2 });
    expect(database.paths().filter(path => path.startsWith("outboxEvents/"))).toEqual([]);
  });

  it("persists deletion time only in the canonical transaction", async () => {
    const database = new InMemoryFirestore();
    seed(database);
    await execute(database, "ledger.delete-transaction.v1", { transactionId: "captured", expectedVersion: 2 });
    expect(database.document("expenses/captured")).toBeUndefined();
    for (const path of [canonical("captured")]) {
      expect(database.document(path)).toMatchObject({ lifecycleState: "deleted", deletedAt: now, aggregateVersion: 3 });
    }
  });

  it("preserves capture lineage, immutable card evidence and time on monthly children", async () => {
    const database = new InMemoryFirestore();
    seed(database);
    const result = await execute(database, "ledger.split-existing-transaction-monthly.v1", { transactionId: "captured", expectedVersion: 2, months: 3 }) as { transactionIds: string[] };
    expect(result.transactionIds).toHaveLength(3);
    for (const id of result.transactionIds) {
      for (const path of [canonical(id)]) {
        expect(database.document(path)).toMatchObject({ captureLineageId: "capture-original", cardEvidence: "현대카드|1234", localTime: "12:34", source: "notification", originChannel: "android", memo: "원본 메모" });
      }
    }
  });
});
