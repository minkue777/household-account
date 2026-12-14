import type * as firestore from "firebase-admin/firestore";

import { readUsableCategoryIds } from "../../adapters/firebase/categories/firebaseCategoryReferenceReader";
import { FirebaseItemSplitStore } from "../../adapters/firebase/ledger/firebaseItemSplitStore";
import { createItemSplitRestorationCommands } from "../../contexts/household-finance/ledger/application/commands/itemSplitRestorationService";
import {
  HouseholdCommandRejection,
  type HouseholdCommandHandler,
} from "./householdCommand";
import {
  numberValue, optionalString, optionalTags, record, stringValue, versionMap, writableActor,
} from "./ledgerCommandInput";

function itemDraft(raw: unknown) {
  const item = record(raw);
  return {
    merchant: stringValue(item, "merchant"),
    amountInWon: numberValue(item, "amountInWon"),
    categoryId: stringValue(item, "categoryId"),
    memo: optionalString(item, "memo") ?? "",
    ...(item.tags === undefined ? {} : { tags: optionalTags(item) }),
  };
}

export function ledgerItemSplitHandlers(
  database: firestore.Firestore,
): [string, HouseholdCommandHandler][] {
  return [
    [
      "ledger.split-transaction.v1",
      {
        requiresHouseholdWrite: true,
        async execute(context) {
          const payload = record(context.envelope.payload);
          const verifiedActor = writableActor(context);
          const operation =
            payload.operation === undefined ? undefined : record(payload.operation);
          if (
            operation !== undefined &&
            stringValue(operation, "kind") !== "items"
          ) {
            throw new HouseholdCommandRejection("SPLIT_OPERATION_INVALID");
          }
          const rawItems = operation?.items ?? payload.items;
          if (!Array.isArray(rawItems)) throw new HouseholdCommandRejection("ITEMS_REQUIRED");
          const items = rawItems.map(itemDraft);
          const baseDraft = operation?.baseDraft === undefined ? undefined : itemDraft(operation.baseDraft);
          const categories = await readUsableCategoryIds(database, verifiedActor.householdId);
          if (
            items.some(({ categoryId }) => !categories.has(categoryId)) ||
            (baseDraft !== undefined && !categories.has(baseDraft.categoryId))
          ) {
            throw new HouseholdCommandRejection("CATEGORY_NOT_USABLE");
          }
          const result = await createItemSplitRestorationCommands({
            store: new FirebaseItemSplitStore(
              database,
              verifiedActor,
              context.requestedAt,
            ),
          }).split({
            actor: {
              householdId: verifiedActor.householdId,
              memberId: verifiedActor.actingMemberId,
            },
            operationKey: context.envelope.commandId,
            sourceId: stringValue(payload, "transactionId"),
            expectedVersion: numberValue(payload, "expectedVersion"),
            items,
            ...(baseDraft === undefined ? {} : { baseDraft }),
          });
          if (result.kind === "Split") {
            return { transactionIds: result.derivedIds };
          }
          if (result.kind === "Restored") {
            return { transactionIds: [result.transactionId] };
          }
          throw new HouseholdCommandRejection(result.code, result.kind === "RetryableFailure");
        },
      },
    ],
    [
      "ledger.restore-item-split.v1",
      {
        requiresHouseholdWrite: true,
        async execute(context) {
          const payload = record(context.envelope.payload);
          const verifiedActor = writableActor(context);
          const sourceId = stringValue(payload, "sourceId");
          const expectedVersions = versionMap(payload.expectedVersions);
          const store = new FirebaseItemSplitStore(database, verifiedActor, context.requestedAt);
          const result = await createItemSplitRestorationCommands({
            store,
            resolveRestorationSourceVersion(source, expectedVersion) {
              if (source === undefined) throw new HouseholdCommandRejection("TRANSACTION_NOT_FOUND");
              // Hidden originals are immutable to ordinary commands; the UoW
              // rechecks the same version loaded by the restoration service.
              return expectedVersion ?? source.aggregateVersion;
            },
          }).restore({
            actor: { householdId: verifiedActor.householdId, memberId: verifiedActor.actingMemberId },
            operationKey: context.envelope.commandId, sourceId,
            expectedVersions,
          });
          if (result.kind === "Restored") return { transactionId: result.transactionId };
          throw new HouseholdCommandRejection(result.kind === "Split" ? "RESTORATION_RECEIPT_MISMATCH" : result.code, result.kind === "RetryableFailure");
        },
      },
    ],
  ];
}
