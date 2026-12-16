import type * as firestore from "firebase-admin/firestore";
import { expect, it } from "vitest";
import { FirebaseRuntimeMigrationPersistence } from "../../../src/adapters/firebase/migration/firebaseRuntimeMigrationPersistence";
import {
  RUNTIME_MIGRATION_KIND, RUNTIME_MIGRATION_SCHEMA_SCOPE,
  runtimeMigrationCandidateDecisionHash, runtimeMigrationCheckpoint, runtimeMigrationHash,
} from "../../../src/operations/migration/public";
import { InMemoryFirestore } from "../../support/in-memory-firestore";

it("이미 반영한 페이지는 진행된 체크포인트를 반환하고 영수증만 앞선 경우에는 이관을 차단한다", async () => {
  const memory = new InMemoryFirestore();
  const persistence = new FirebaseRuntimeMigrationPersistence(memory as unknown as firestore.Firestore, "test");
  const planPath = "operationsMigrationPlans/test-plan";
  const appliedAt = "2026-12-16T00:00:00.000Z";
  const source = { householdId: "house", amount: 500 };
  const decision = {
    sourcePath: "expenses/one",
    sourceFingerprint: runtimeMigrationHash({ path: "expenses/one", data: source }),
    targetPath: "households/house/ledgerTransactions/one", targetData: source,
    logicalCollection: "ledger", amountInWon: 500, action: "create",
  };
  const decisionHash = runtimeMigrationCandidateDecisionHash(decision);
  const summary = { count: 1, amountInWon: 500, decisionHash };
  const initial = {
    scope: {
      projectId: "test", householdId: "house", migrationId: "migration", operatorId: "operator",
      migrationKind: RUNTIME_MIGRATION_KIND, schemaScope: RUNTIME_MIGRATION_SCHEMA_SCOPE,
    },
    sourceSummary: summary, expectedTargetSummary: summary, status: "planned",
    candidateCount: 1, nextIndex: 0, checkpoint: runtimeMigrationCheckpoint("test-plan", 0),
  };
  memory.seed(planPath, initial);
  memory.seed(`${planPath}/candidates/one`, { index: 0, candidateId: "one", ...decision, decisionHash });
  memory.seed(decision.sourcePath, source);
  const plan = (await persistence.loadPlan("test-plan"))!;
  const input = { plan, pageSize: 1, appliedAt };
  expect(await persistence.applyNextPage(input)).toMatchObject({ kind: "page-applied", plan: { nextIndex: 1 } });
  expect(await persistence.applyNextPage(input)).toMatchObject({ kind: "page-replayed", plan: { nextIndex: 1 } });

  memory.seed(planPath, initial);
  memory.clearTransactionReads();
  expect(await persistence.applyNextPage(input)).toEqual({
    kind: "blocked", code: "MIGRATION_TARGET_CONFLICT", checkpoint: initial.checkpoint,
  });
  expect(memory.transactionReads().filter(read => read.path === planPath)).toHaveLength(1);
  expect(memory.document(planPath)).toEqual(initial);
  expect(memory.document(decision.targetPath)).toEqual(source);
  expect(memory.paths("operationsMigrationPageReceipts/")).toHaveLength(1);
});
