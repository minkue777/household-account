import type * as firestore from "firebase-admin/firestore";

import { readUsableCategoryIds } from "../../adapters/firebase/categories/firebaseCategoryReferenceReader";
import { FirebaseMonthlySplitLifecycleStore } from "../../adapters/firebase/ledger/firebaseMonthlySplitLifecycleStore";
import { createMonthlySplitLifecycleCommands } from "../../contexts/household-finance/ledger/application/commands/monthlySplitLifecycleService";
import type { SplitLifecycleResult } from "../../contexts/household-finance/ledger/domain/model/monthlySplitLifecycle";
import {
  HouseholdCommandRejection,
  type HouseholdCommandActor,
  type HouseholdCommandHandler,
} from "./householdCommand";
import {
  numberValue, optionalString, optionalTags, record, stringValue, transactionTypeValue, versionMap, writableActor,
} from "./ledgerCommandInput";

function splitTransactionIds(result: SplitLifecycleResult) {
  if (result.kind === "success") return result.transactionIds;
  throw new HouseholdCommandRejection(result.code, result.kind === "retryable-failure");
}

export function ledgerMonthlySplitHandlers(
  database: firestore.Firestore,
): [string, HouseholdCommandHandler][] {
  function commandsFor(actor: HouseholdCommandActor, requestedAt: string) {
    return createMonthlySplitLifecycleCommands({
      store: new FirebaseMonthlySplitLifecycleStore(database, actor, requestedAt),
    });
  }

  return [
    [
      "ledger.split-existing-transaction-monthly.v1",
      {
        requiresHouseholdWrite: true,
        async execute(context) {
          const payload = record(context.envelope.payload);
          const verifiedActor = writableActor(context);
          const result = await commandsFor(verifiedActor, context.requestedAt).splitExisting({
            operationKey: context.envelope.commandId,
            actor: verifiedActor,
            transactionId: stringValue(payload, "transactionId"),
            expectedVersion: numberValue(payload, "expectedVersion"),
            months: numberValue(payload, "months"),
          });
          return {
            transactionIds: splitTransactionIds(result),
            splitGroupId: `monthly-group:${context.envelope.commandId}`,
          };
        },
      },
    ],
    [
      "ledger.record-manual-monthly-split.v1",
      {
        requiresHouseholdWrite: true,
        async execute(context) {
          const payload = record(context.envelope.payload);
          const verifiedActor = writableActor(context);
          const transactionType = transactionTypeValue(payload);
          const categoryId =
            transactionType === "income"
              ? "etc"
              : stringValue(payload, "categoryId");
          if (transactionType === "expense") {
            const categories = await readUsableCategoryIds(database, verifiedActor.householdId);
            if (!categories.has(categoryId)) {
              throw new HouseholdCommandRejection("CATEGORY_NOT_USABLE");
            }
          }
          const memo = optionalString(payload, "memo");
          const merchant =
            transactionType === "income"
              ? "수입"
              : stringValue(payload, "merchant");
          const result = await commandsFor(verifiedActor, context.requestedAt).splitNewManual({
            operationKey: context.envelope.commandId,
            actor: verifiedActor,
            draft: {
              transactionType,
              merchant,
              amountInWon: numberValue(payload, "amountInWon"),
              categoryId,
              accountingDate: stringValue(payload, "accountingDate"),
              ...(payload.tags === undefined ? {} : { tags: optionalTags(payload) }),
              memo:
                memo ??
                (transactionType === "income"
                  ? stringValue(payload, "itemName")
                  : ""),
            },
            months: numberValue(payload, "months"),
          });
          return {
            transactionIds: splitTransactionIds(result),
            splitGroupId: `monthly-group:${context.envelope.commandId}`,
          };
        },
      },
    ],
    [
      "ledger.cancel-monthly-split.v1",
      {
        requiresHouseholdWrite: true,
        async execute(context) {
          const payload = record(context.envelope.payload);
          const verifiedActor = writableActor(context);
          const result = await commandsFor(verifiedActor, context.requestedAt).collapse({
            operationKey: context.envelope.commandId,
            groupId: stringValue(payload, "splitGroupId"),
            expectedVersions: versionMap(payload.expectedVersions),
          });
          splitTransactionIds(result);
          return {};
        },
      },
    ],
    [
      "ledger.reconfigure-monthly-split.v1",
      {
        requiresHouseholdWrite: true,
        async execute(context) {
          const payload = record(context.envelope.payload);
          const verifiedActor = writableActor(context);
          const splitGroupId = stringValue(payload, "splitGroupId");
          const result = await commandsFor(verifiedActor, context.requestedAt).reconfigure({
            operationKey: context.envelope.commandId,
            groupId: splitGroupId,
            months: numberValue(payload, "months"),
            expectedVersions: versionMap(payload.expectedVersions),
          });
          splitTransactionIds(result);
          return { splitGroupId };
        },
      },
    ],
  ];
}
