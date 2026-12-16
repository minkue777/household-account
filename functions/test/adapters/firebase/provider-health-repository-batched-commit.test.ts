import { describe, expect, it, vi } from "vitest";
import { createProviderHealthApplication } from "../../../src/platform/external-operations/application/providerHealthApplication";
import type { Firestore } from "firebase-admin/firestore";
import { FirebaseProviderHealthRepository } from "../../../src/adapters/firebase/operations/firebaseProviderHealth";
import { InMemoryFirestore, documentReadPaths } from "../../support/in-memory-firestore";

function input(version: number): Parameters<FirebaseProviderHealthRepository["commit"]>[0] {
  const quote = { instrumentId: "public-instrument", price: 70000 + version, currency: "KRW", provider: "naver-domestic", observedAt: `2026-09-07T00:00:0${version}Z` };
  const health = { provider: "naver-domestic", operation: "market-quote", status: "healthy", lastAttemptAt: quote.observedAt, lastSuccessAt: quote.observedAt, consecutiveFailedRuns: 0, lastResultKind: "SUCCESS", alertState: "closed", version } as const;
  return { executionKey: `run-${version}`, quote, health, result: { kind: "quote-updated", quote, health } };
}

describe("provider health atomic batch reads", () => {
  it("reads receipt and health in one batch while retaining replay priority and optimistic version checks", async () => {
    const memory = new InMemoryFirestore();
    const runTransaction = memory.runTransaction.bind(memory);
    const batches: string[][] = [];
    memory.runTransaction = async operation => runTransaction(async transaction => {
      const getAll = transaction.getAll.bind(transaction);
      transaction.getAll = async (...references) => {
        batches.push(documentReadPaths(references));
        return getAll(...references);
      };
      return operation(transaction);
    });
    const repository = new FirebaseProviderHealthRepository(memory as unknown as Firestore);
    await repository.commit(input(1));
    expect(batches).toHaveLength(1);
    expect(batches[0]).toEqual([expect.stringContaining("/providerHealthReceipts/"), expect.stringContaining("/providerHealth/")]);
    expect(memory.transactionReads()).toHaveLength(2);
    await repository.commit(input(2));
    await expect(repository.commit(input(1))).resolves.toBeUndefined();
    await expect(repository.commit({ ...input(2), executionKey: "competing-run" })).rejects.toThrow("PROVIDER_HEALTH_CONCURRENT_UPDATE");
    expect(batches).toHaveLength(4);
    expect(memory.paths("operations/runtime/providerHealthReceipts/")).toHaveLength(2);
    expect(memory.paths("operations/runtime/providerQuotes/")).toHaveLength(1);
    await expect(repository.readProviderState("naver-domestic", "market-quote")).resolves.toMatchObject({
      health: { version: 2 }, lastQuoteInstrumentId: "public-instrument",
    });
    await expect(repository.getQuote("public-instrument")).resolves.toMatchObject({ price: 70002 });
  });

  it("uses one health snapshot for fallback while rechecking the version inside the transaction", async () => {
    const memory = new InMemoryFirestore();
    const repository = new FirebaseProviderHealthRepository(memory as unknown as Firestore);
    await repository.commit(input(1));
    memory.clearTransactionReads();
    const reads = vi.spyOn(memory, "document");
    const application = createProviderHealthApplication({
      repository,
      runner: { run: async () => ({
        attempts: [], finalResult: { kind: "RETRYABLE_FAILURE", code: "TIMEOUT" },
      }) },
      observations: { record: () => {} },
      alerts: { transition: async () => {} },
      hash: { hash: value => value },
      notificationChannelResource: "test",
    });

    const result = await application.refresh({
      provider: "naver-domestic", operation: "market-quote", executionKey: "outage",
      expectedData: true, observedAt: "2026-09-07T00:00:02Z",
    });

    expect(result).toMatchObject({
      kind: "last-success-retained", quote: { price: 70001 }, health: { version: 2, status: "degraded" },
    });
    expect(reads.mock.calls.filter(([path]) => path.includes("/providerHealth/"))).toHaveLength(2);
    expect(memory.transactionReads().filter(({ path }) => path.includes("/providerHealth/"))).toHaveLength(1);
    expect(reads.mock.calls.filter(([path]) => path.includes("/providerQuotes/"))).toHaveLength(1);
    expect(result.health).not.toHaveProperty("lastQuoteInstrumentId");
    await expect(application.getHealth("naver-domestic", "market-quote")).resolves.toEqual(result.health);
    await expect(repository.getReceipt("outage")).resolves.toEqual(result);
  });

  it("propagates an unavailable batch read without writing health, quote or receipt", async () => {
    const memory = new InMemoryFirestore();
    const runTransaction = memory.runTransaction.bind(memory);
    memory.runTransaction = async operation => runTransaction(async transaction => {
      transaction.getAll = async () => { throw new Error("batch unavailable"); };
      return operation(transaction);
    });
    const repository = new FirebaseProviderHealthRepository(memory as unknown as Firestore);
    await expect(repository.commit(input(1))).rejects.toThrow("batch unavailable");
    expect(memory.paths("operations/runtime/")).toEqual([]);
  });
});
