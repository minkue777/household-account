import type * as firestore from "firebase-admin/firestore";

import { FirebaseTransformationLineageStore } from "../../adapters/firebase/ledger/firebaseTransformationLineageStore";
import { DeviceWork } from "../../adapters/firebase/privacy/deviceWork";
import { createLedgerTransformationCommands } from "../../contexts/household-finance/ledger/application/commands/transformationLineageService";
import type {
  LedgerTransformationResult,
  LedgerTransformationTransaction,
} from "../../contexts/household-finance/ledger/domain/model/transformationLineage";
import {
  HouseholdCommandRejection,
  type HouseholdCommandHandler,
} from "./householdCommand";
import { numberValue, record, stringValue, versionMap, writableActor } from "./ledgerCommandInput";

function transformationSuccess(
  result: LedgerTransformationResult,
): Extract<LedgerTransformationResult, { kind: "success" }> {
  if (result.kind === "success") return result;
  throw new HouseholdCommandRejection(
    result.code,
    result.kind === "retryable-failure",
  );
}

function transformationTransactionValue(
  householdId: string,
  transaction: LedgerTransformationTransaction,
) {
  return {
    transactionId: transaction.transactionId,
    householdId,
    transactionType: transaction.transactionType,
    merchant: transaction.merchant,
    memo: transaction.memo,
    tags: transaction.tags ?? [],
    amountInWon: transaction.amountInWon,
    categoryId: transaction.categoryId,
    accountingDate: transaction.accountingDate,
    localTime: transaction.localTime,
    cardDisplay: transaction.cardDisplay,
    cardType: transaction.cardType,
    ...(transaction.provenance.localCurrencyType === undefined
      ? {}
      : { localCurrencyType: transaction.provenance.localCurrencyType }),
    source: transaction.provenance.source,
    creatorMemberId: transaction.provenance.creatorMemberId,
    lifecycleState:
      transaction.lifecycleState === "deleted" ? "deleted" : "active",
    aggregateVersion: transaction.aggregateVersion,
    ...(transaction.mergeLeafIds === undefined
      ? {}
      : { mergeLeafIds: [...transaction.mergeLeafIds] }),
  };
}

export function ledgerMergeHandlers(
  database: firestore.Firestore,
): [string, HouseholdCommandHandler][] {
  return [
    [
      "ledger.merge-transactions.v1",
      {
        requiresHouseholdWrite: true,
        async execute(context) {
          const payload = record(context.envelope.payload);
          const verifiedActor = writableActor(context);
          const targetTransactionId = stringValue(payload, "targetTransactionId");
          const sourceTransactionId = stringValue(payload, "sourceTransactionId");
          if (targetTransactionId === sourceTransactionId) {
            throw new HouseholdCommandRejection("MERGE_LEAF_OVERLAP");
          }
          DeviceWork.prepareLedgerMerge(verifiedActor, context.envelope, targetTransactionId, sourceTransactionId);
          const store = new FirebaseTransformationLineageStore(
            database,
            verifiedActor,
            context.requestedAt,
          );
          const commands = createLedgerTransformationCommands({
            store,
            clock: { now: () => context.requestedAt },
          });
          const result = transformationSuccess(
            await commands.merge({
              operationKey: context.envelope.commandId,
              targetId: targetTransactionId,
              sourceIds: [sourceTransactionId],
              expectedVersions: versionMap(payload.expectedVersions),
            }),
          );
          const mergedTransactionId = result.transactionIds[0];
          if (mergedTransactionId === undefined) {
            throw new HouseholdCommandRejection(
              "MERGED_TRANSACTION_RESULT_MISSING",
              true,
            );
          }
          const isMerged = (candidate: LedgerTransformationTransaction) =>
            candidate.transactionId === mergedTransactionId;
          const transaction = result.transactions?.find(isMerged) ??
            (await store.load({ transactionIds: [mergedTransactionId] })).transactions.find(isMerged);
          if (transaction === undefined) {
            throw new HouseholdCommandRejection(
              "MERGED_TRANSACTION_RESULT_MISSING",
              true,
            );
          }
          return {
            transactionId: mergedTransactionId,
            transaction: transformationTransactionValue(
              verifiedActor.householdId,
              transaction,
            ),
          };
        },
      },
    ],
    [
      "ledger.unmerge-transaction.v1",
      {
        requiresHouseholdWrite: true,
        async execute(context) {
          const payload = record(context.envelope.payload);
          const verifiedActor = writableActor(context);
          const commands = createLedgerTransformationCommands({
            store: new FirebaseTransformationLineageStore(
              database,
              verifiedActor,
              context.requestedAt,
            ),
            clock: { now: () => context.requestedAt },
          });
          const { transactionIds } = transformationSuccess(
            await commands.unmerge({
              operationKey: context.envelope.commandId,
              mergedTransactionId: stringValue(payload, "transactionId"),
              expectedVersion: numberValue(payload, "expectedVersion"),
            }),
          );
          return { transactionIds };
        },
      },
    ],
  ];
}
