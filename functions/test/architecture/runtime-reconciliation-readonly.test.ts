import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { InMemoryFirestore } from "../support/in-memory-firestore";
// @ts-expect-error 운영용 ESM 스크립트에는 TypeScript 선언이 없습니다.
import { reconcileHousehold } from "../../scripts/reconcile-legacy-runtime.mjs";

describe("런타임 reconciliation 운영 경계", () => {
  it("차이가 있는 가구를 읽어 금액 불일치를 보고하며 원본 ID와 문서를 보존한다", async () => {
    const db = new InMemoryFirestore();
    const householdId = "private-household-marker";
    db.seed("expenses/expense", { householdId, amount: 4800 });
    db.seed("households/" + householdId + "/ledgerTransactions/expense", { amountInWon: 5000 });
    db.seed("expenses/other", { householdId: "other-household", amount: 1 });
    const writes = vi.spyOn(db, "write");
    const deletes = vi.spyOn(db, "remove");
    const transactions = vi.spyOn(db, "runTransaction");
    const report = await reconcileHousehold(db, "demo-reconciliation", householdId);
    expect(report).toMatchObject({ mode: "READ_ONLY_RECONCILIATION", status: "MISMATCH",
      householdIdHash: createHash("sha256").update(householdId).digest("hex").slice(0, 20) });
    expect(report.comparisons).toContainEqual(expect.objectContaining({
      name: "ledger", status: "MISMATCH", legacy: expect.objectContaining({ storedCount: 1 }),
      canonical: expect.objectContaining({ storedCount: 1 }),
    }));
    expect(JSON.stringify(report)).not.toContain(householdId);
    expect(writes).not.toHaveBeenCalled();
    expect(deletes).not.toHaveBeenCalled();
    expect(transactions).not.toHaveBeenCalled();
  });
});
