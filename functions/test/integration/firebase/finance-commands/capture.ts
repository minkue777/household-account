import type { Firestore } from "firebase-admin/firestore";
import { expect } from "vitest";
import { categoryCatalogDocument } from "../../../support/category-catalog-document";
import { createLedgerHouseholdCommandHandlers } from "../../../../src/bootstrap/commands/ledgerHouseholdCommandHandlers";
import { createAndroidProviderParser, createAndroidRawNotificationSubmissionApplication } from "../../../../src/contexts/payment-capture/android-payment-ingestion/public";
import { createCaptureSubmissionApplication } from "../../../../src/contexts/payment-capture/android-payment-ingestion/application/captureSubmissionApplication";
import { createCaptureBranchSubmissionApplication } from "../../../../src/contexts/payment-capture/android-payment-ingestion/application/captureBranchSubmissionApplication";
import { createCaptureTransactionGatewayApplication } from "../../../../src/contexts/payment-capture/android-payment-ingestion/application/captureTransactionGatewayApplication";
import { FirebaseCaptureConfigurationQuery } from "../../../../src/adapters/firebase/payment-capture/firebaseCaptureConfigurationQuery";
import { FirebaseCaptureLedgerPersistence } from "../../../../src/adapters/firebase/payment-capture/firebaseCaptureLedgerPersistence";
import { FirebaseTransformationLineageStore } from "../../../../src/adapters/firebase/ledger/firebaseTransformationLineageStore";
import { createLedgerTransformationCommands } from "../../../../src/contexts/household-finance/ledger/application/commands/transformationLineageService";
import { FirebaseCaptureSubmissionReceiptStore, Sha256CapturePayloadFingerprint } from "../../../../src/adapters/firebase/payment-capture/firebaseCaptureSubmissionReceiptStore";
import { Sha256AndroidRawNotificationHasher } from "../../../../src/adapters/crypto/payment-capture/sha256AndroidRawNotificationHasher";
import { actor, execute, HOUSEHOLD_ID, REQUESTED_AT } from "./commandFixture";

export async function cancelSelectedLineage(database: Firestore) {
  const household = database.collection("households").doc(HOUSEHOLD_ID);
  const persistence = new FirebaseCaptureLedgerPersistence(database);
  const created: { id: string; lineage: string }[] = [];
  for (const [key, amountInWon, date] of [["old", 4000, "2026-09-07"], ["first", 4000, "2026-09-29"], ["second", 7000, "2026-09-29"], ["actual", 3500, "2026-09-29"]] as const) {
    const result = await persistence.recordApproval({ householdId: HOUSEHOLD_ID, downstreamKey: key,
      branch: { observationId: key, originChannel: "android-notification", creatorMemberId: "member-finance",
        sourceType: "gyeonggi-local-currency", parser: { parserId: "gyeonggi-local-currency-parser", parserVersion: "1.0.0" },
        rawPayloadHash: `sha256:${"a".repeat(64)}`, occurredAt: `${date}T16:00:00+09:00`, accountingDate: date,
        amountInWon, originalMerchant: "테스트약국", merchant: "테스트약국", categoryId: "etc", memo: "",
        cardEvidence: { companyLabel: "경기지역화폐" }, localCurrencyType: "gyeonggi" } });
    expect(result.kind).toBe("recorded");
    if (result.kind !== "recorded") throw new Error("capture required");
    created.push({ id: result.transactionId, lineage: result.captureLineageId });
  }
  const balance = household.collection("localCurrencyBalances").doc("gyeonggi");
  await balance.set({ balanceInWon: 962089, aggregateVersion: 155, observedAt: "2026-10-01T16:22:00+09:00" });
  const beforeBalance = (await balance.get()).data();
  const service = createLedgerTransformationCommands({
    store: new FirebaseTransformationLineageStore(database, actor, REQUESTED_AT),
    clock: { now: () => REQUESTED_AT },
  });
  for (const chosen of created.slice(1, 3)) {
    const command = { cancellationKey: `recovery-${chosen.id}`, captureLineageId: chosen.lineage, expectedLineageVersion: 1 };
    expect(await service.cancelCapturedLineage({ ...command, expectedLineageVersion: 2 })).toMatchObject({ kind: "conflict" });
    const result = await service.cancelCapturedLineage(command);
    expect(result.kind).toBe("success");
    expect(await service.cancelCapturedLineage(command)).toEqual(result);
    expect((await household.collection("ledgerTransactions").doc(chosen.id).get()).exists).toBe(false);
    const claims = await household.collection("ledgerDedupKeys").where("captureLineageId", "==", chosen.lineage).get();
    expect(claims.docs.map(doc => doc.data().state)).toEqual(["cancelled"]);
  }
  expect((await household.collection("ledgerTransactions").get()).docs.map(doc => doc.id).sort()).toEqual([created[0].id, created[3].id].sort());
  expect((await balance.get()).data()).toEqual(beforeBalance);
}

export async function cancelTransformedApproval(
  database: Firestore,
  { transformation, gross, cashback }: { transformation: string; gross: number; cashback: number },
) {
  const household = database.collection("households").doc(HOUSEHOLD_ID);
  await household.collection("registeredCards").doc("toss").set({ ownerMemberId: actor.actingMemberId, companyLabel: "토스", lifecycleState: "active" });
  await household.collection("categoryCatalog").doc("current").set(categoryCatalogDocument(HOUSEHOLD_ID, [{ categoryId: "etc" }], { defaultCategoryId: "etc" }));
  const raw = createAndroidRawNotificationSubmissionApplication({
    parser: createAndroidProviderParser(),
    payloads: new Sha256AndroidRawNotificationHasher(),
    clock: { now: () => REQUESTED_AT },
    submissions: createCaptureSubmissionApplication({
      branches: createCaptureBranchSubmissionApplication({
        receipts: new FirebaseCaptureSubmissionReceiptStore(database),
        payloads: new Sha256CapturePayloadFingerprint(),
        transactions: createCaptureTransactionGatewayApplication({ configuration: new FirebaseCaptureConfigurationQuery(database), ledger: new FirebaseCaptureLedgerPersistence(database) }),
        balances: { recordBalanceObservation: async () => { throw new Error("Toss has no balance branch"); } },
      }),
    }),
  });
  const submit = (cancel: boolean) => raw.submit({
    actor: { principalId: actor.principalUid, householdId: HOUSEHOLD_ID, actingMemberId: actor.actingMemberId, capabilities: ["paymentCapture:submit"] },
    input: {
      contractVersion: "android-raw-notification.v1",
      observationId: `observation.toss.${cancel ? "cancel" : "approval"}`,
      packageName: "viva.republica.toss",
      notification: { postedAt: cancel ? "2026-07-22T10:00:00+09:00" : "2026-07-21T10:00:00+09:00", title: "토스", textLines: ["토스뱅크 체크카드 | 원래 가맹점", `${gross}원 결제${cancel ? " 취소" : ""}`, `${cashback}원 캐시백`] },
    },
  });
  const approved = await submit(false);
  if (approved.kind !== "success" || approved.value.transactionResult?.kind !== "created") throw new Error(`Approval required: ${JSON.stringify(approved)}`);
  const transactionId = approved.value.transactionResult.transactionId;
  const canonical = household.collection("ledgerTransactions");
  expect(approved.value.transactionResult.quickEditSnapshot?.amountInWon).toBe(gross);
  expect((await canonical.doc(transactionId).get()).data()?.amountInWon).toBe(gross);
  expect((await database.collection("expenses").doc(transactionId).get()).exists).toBe(false);
  const evidence = (await household.collection("captureRecords").get()).docs[0];
  expect(evidence.data()).toMatchObject({ amountInWon: gross, approvalAmountInWon: gross });
  const handlers = createLedgerHouseholdCommandHandlers(database);
  let derivedIds: string[] = [];
  if (transformation === "edit") {
    const edited = await execute(handlers, "ledger.update-transaction.v1", "edit-toss", { transactionId, expectedVersion: 1, patch: { amountInWon: 7_500, merchant: "바꾼 가맹점" } });
    expect(edited).toMatchObject({ amountInWon: 7_500, merchant: "바꾼 가맹점", aggregateVersion: 2 });
  } else {
    const split = await execute(handlers, "ledger.split-existing-transaction-monthly.v1", "split-toss", { transactionId, expectedVersion: 1, months: 2 }) as { transactionIds: string[] };
    derivedIds = split.transactionIds;
    expect(derivedIds).toHaveLength(2);
    for (const id of derivedIds) expect((await canonical.doc(id).get()).data()?.amountInWon).toBe(Math.floor(gross / 2));
    expect((await canonical.doc(derivedIds[1]).get()).data()?.accountingDate).toBe("2026-08-21");
  }
  expect((await evidence.ref.get()).data()).toEqual(evidence.data());
  const cancelled = await submit(true);
  expect(cancelled).toMatchObject({ kind: "success", value: { transactionResult: { kind: "cancelled", transactionIds: expect.arrayContaining([transactionId, ...derivedIds]) } } });
  for (const id of [transactionId, ...derivedIds]) {
    expect((await canonical.doc(id).get()).exists).toBe(false);
    expect((await database.collection("expenses").doc(id).get()).exists).toBe(false);
  }
  expect((await evidence.ref.get()).data()).not.toHaveProperty("approvalAmountInWon");
  const outboxCount = (await database.collection("outboxEvents").get()).size;
  expect(await submit(true)).toEqual(cancelled);
  expect((await database.collection("outboxEvents").get()).size).toBe(outboxCount);
}
