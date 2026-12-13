import type * as firestore from "firebase-admin/firestore";
import { describe, expect, it } from "vitest";

import { categoryCatalogDocument } from "../support/category-catalog-document";
import { createLedgerHouseholdCommandHandlers } from "../../src/bootstrap/commands/ledgerHouseholdCommandHandlers";
import type { HouseholdCommandExecutionContext } from "../../src/bootstrap/commands/householdCommand";

const receiptResult = {
  kind: "success",
  value: {
    transactionId: "transaction-1",
    householdId: "household-1",
    transactionType: "expense",
    merchant: "가맹점",
    memo: "",
    amountInWon: 10_000,
    categoryId: "etc",
    accountingDate: "2026-07-22",
    localTime: "12:00",
    cardDisplay: "수동",
    cardType: "manual",
    creatorMemberId: "member-1",
    lifecycleState: "active",
    aggregateVersion: 1,
  },
};

function subject() {
  let categoryReads = 0;
  const database = {
    runTransaction: (operation: (transaction: unknown) => unknown) => operation({
      getAll: (...documents: firestore.DocumentReference[]) => Promise.all(documents.map(document => document.get())),
    }),
    collection(name: string) {
      if (name === "principalMembershipClaims") {
        return { doc: () => ({ get: async () => ({
          exists: true,
          data: () => ({ principalUid: "uid-1", householdId: "household-1", memberId: "member-1", lifecycleState: "active" }),
        }) }) };
      }
      if (name === "households") {
        return { doc: () => ({ collection: (collectionName: string) => {
          if (collectionName !== "categoryCatalog") throw new Error(`Unexpected category read: ${collectionName}`);
          return { doc: () => ({ get: async () => {
            categoryReads += 1;
            return { data: () => categoryCatalogDocument("household-1", [{ categoryId: "etc" }]) };
          } }) };
        } }) };
      }
      if (name === "commandReceipts") {
        return {
          doc: () => ({
            collection: () => ({
              doc: () => ({
                get: async () => ({
                  exists: true,
                  data: () => ({ result: receiptResult }),
                }),
              }),
            }),
          }),
        };
      }
      throw new Error(`Unexpected collection read: ${name}`);
    },
  } as unknown as firestore.Firestore;

  const handlers = createLedgerHouseholdCommandHandlers(database);
  const execute = (command: string, payload: Record<string, unknown>) =>
    handlers.get(command)!.execute({
      envelope: {
        contractVersion: "household-command.v1",
        commandId: `command-${command}`,
        idempotencyKey: `command-${command}`,
        householdId: "household-1",
        command,
        payload,
      },
      principalUid: "uid-1",
      actor: {
        principalUid: "uid-1",
        householdId: "household-1",
        actingMemberId: "member-1",
        capabilities: ["household.write"],
      },
      requestedAt: "2026-07-22T12:00:00.000Z",
    } satisfies HouseholdCommandExecutionContext);

  return { execute, categoryReads: () => categoryReads };
}

describe("Ledger command category lookup boundary", () => {
  it.each([["transfer", "TRANSACTION_TYPE_INVALID"], ["Expense", "TRANSACTION_TYPE_INVALID"], ["", "TRANSACTION_TYPE_INVALID"], [undefined, "TRANSACTIONTYPE_REQUIRED"], [null, "TRANSACTIONTYPE_REQUIRED"], [123, "TRANSACTIONTYPE_REQUIRED"]])("알 수 없는 수동 거래 유형 %s는 저장소 접근 전에 거부한다", async (transactionType, code) => {
    const handlers = createLedgerHouseholdCommandHandlers({} as firestore.Firestore);
    const execute = handlers.get("ledger.record-manual-transaction.v1")!.execute;
    await expect(execute({ principalUid: "uid-1", requestedAt: "2026-07-22T12:00:00Z", envelope: { contractVersion: "household-command.v1", command: "ledger.record-manual-transaction.v1", commandId: "invalid-type", idempotencyKey: "invalid-type", householdId: "household-1", payload: {
      transactionType, merchant: "가맹점", amountInWon: 10_000,
      categoryId: "etc", accountingDate: "2026-07-22",
    } } } as HouseholdCommandExecutionContext)).rejects.toMatchObject({ code });
  });

  it("기본 CRUD만 도메인 command receipt fast path를 선언한다", () => {
    const database = {} as firestore.Firestore;
    const handlers = createLedgerHouseholdCommandHandlers(database);

    expect(
      [
        "ledger.record-manual-transaction.v1",
        "ledger.update-transaction.v1",
        "ledger.change-transaction-category.v1",
        "ledger.delete-transaction.v1",
      ].map((command) => handlers.get(command)?.idempotencyBoundary),
    ).toEqual(Array(4).fill("domain-command-id"));
    expect(
      handlers.get("ledger.request-notification.v1")?.idempotencyBoundary,
    ).toBe(undefined);
    expect(
      handlers.get("ledger.split-transaction.v1")?.idempotencyBoundary,
    ).toBe(undefined);
  });

  it.each([
    [
      "memo update",
      "ledger.update-transaction.v1",
      { transactionId: "transaction-1", expectedVersion: 1, patch: { memo: "변경" } },
    ],
    [
      "delete",
      "ledger.delete-transaction.v1",
      { transactionId: "transaction-1", expectedVersion: 1 },
    ],
    [
      "notification request",
      "ledger.request-notification.v1",
      { transactionId: "transaction-1", expectedVersion: 1 },
    ],
  ])("%s receipt replay does not scan the category catalog", async (_case, command, payload) => {
    const fixture = subject();

    await fixture.execute(command, payload);

    expect(fixture.categoryReads()).toBe(0);
  });

  it("explicit category payload validates the catalog even on this adapter receipt path", async () => {
    const fixture = subject();

    await fixture.execute("ledger.update-transaction.v1", {
      transactionId: "transaction-1",
      expectedVersion: 1,
      patch: { categoryId: "etc" },
    });

    expect(fixture.categoryReads()).toBe(1);
  });

  it("저장된 수동 등록 receipt는 카테고리 재조회 없이 재생한다", async () => {
    const fixture = subject();

    const result = await fixture.execute("ledger.record-manual-transaction.v1", {
      transactionType: "expense",
      merchant: "가맹점",
      amountInWon: 10_000,
      categoryId: "etc",
      accountingDate: "2026-07-22",
    });

    expect(result).toEqual(receiptResult.value);
    expect(fixture.categoryReads()).toBe(0);
  });
});
