import type { Firestore } from "firebase-admin/firestore";
import { describe, expect, it } from "vitest";

import { prepareDeviceBalance } from "../../../src/adapters/firebase/payment-capture/deviceCaptureBalance";
import { paymentCommand } from "../../support/capture-submission-command";
import { InMemoryFirestore } from "../../support/in-memory-firestore";

const root = "households/household-1";
const balancePath = root + "/localCurrencyBalances/gyeonggi";
const balance = {
  branchId: "balance-1", currencyType: "gyeonggi", balanceInWon: 0, observedAt: "2026-07-19T10:05:01+09:00",
} as const;

describe("device capture balance", () => {
  it.each(["android-notification", "ios-shortcut"] as const)(
    "%s saves the first balance with the payment after all reads, once",
    async originChannel => {
      const memory = new InMemoryFirestore();
      const db = memory as unknown as Firestore;
      memory.seed(root, { lifecycleState: "active" });
      const message = paymentCommand({ rootIdempotencyKey: "first", originChannel, balance });

      await db.runTransaction(async tx => {
        expect(await prepareDeviceBalance(db, tx, message)).toBeTypeOf("function");
      });
      expect(memory.paths()).toEqual([root]);

      await db.runTransaction(async tx => {
        const save = await prepareDeviceBalance(db, tx, message);
        memory.clearTransactionReads();
        tx.create(db.collection("payments").doc("first"), { status: "approved" });
        await save!();
        expect(memory.transactionReads()).toEqual([]);
      });
      expect(memory.document(balancePath)).toMatchObject({ balanceInWon: 0, balanceVersion: 1 });
      expect(memory.document(root + "/homePreferences/home")).toMatchObject({ selectedLocalCurrencyType: "gyeonggi" });
      expect(await db.runTransaction(tx => prepareDeviceBalance(db, tx, message))).toBeUndefined();
      expect(memory.paths(root + "/balanceObservationReceipts/")).toHaveLength(1);
      expect(memory.paths("outboxEvents/")).toHaveLength(2);
    },
  );

  it("does not overwrite a balance whose observation order cannot be proven", async () => {
    const memory = new InMemoryFirestore();
    const db = memory as unknown as Firestore;
    const prior = {
      householdId: "household-1", localCurrencyType: "gyeonggi", balanceId: "current",
      balanceVersion: 7, observationBoundVersion: 6, updatedAt: new Date("2026-07-18T10:00:00+09:00"),
    };
    memory.seed(balancePath, prior);
    const message = paymentCommand({ rootIdempotencyKey: "second", originChannel: "ios-shortcut", balance });
    expect(await db.runTransaction(tx => prepareDeviceBalance(db, tx, message))).toBeUndefined();
    expect(memory.document(balancePath)).toEqual(prior);
    expect(memory.paths()).toEqual([balancePath]);
  });
});
