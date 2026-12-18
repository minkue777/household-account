import { createHash } from "node:crypto";

import type * as firestore from "firebase-admin/firestore";

import { FirebaseLedgerCommandRepository, ledgerCommandEventId, manualLedgerTransactionId } from "../../adapters/firebase/ledger/firebaseLedgerCommandRepository";
import { isDeviceOnlyHousehold } from "../../adapters/firebase/privacy/deviceOnly";
import { readUsableCategoryIds } from "../../adapters/firebase/categories/firebaseCategoryReferenceReader";
import { createFirebaseRememberMerchantRuleParticipant } from "../../adapters/firebase/payment-configuration/firebaseRememberMerchantRuleParticipant";
import { createBasicLedgerCommands } from "../../contexts/household-finance/ledger/application/commands/basicLedgerService";
import type { LedgerCommandResult } from "../../contexts/household-finance/ledger/domain/model/ledgerTransaction";
import {
  HouseholdCommandRejection,
  type HouseholdCommandExecutionContext,
  type HouseholdCommandHandler,
} from "./householdCommand";
import {
  numberValue, optionalString, optionalTags, record, stringValue, transactionTypeValue, writableActor,
} from "./ledgerCommandInput";
import { ledgerItemSplitHandlers } from "./ledgerItemSplitHandlers";
import { ledgerMonthlySplitHandlers } from "./ledgerMonthlySplitHandlers";
import { ledgerMergeHandlers } from "./ledgerMergeHandlers";

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, entry]) => `${JSON.stringify(key)}:${stable(entry)}`)
    .join(",")}}`;
}

function receiptPayloadHash(context: HouseholdCommandExecutionContext): string {
  return createHash("sha256")
    .update(
      stable({
        command: context.envelope.command,
        payload: context.envelope.payload,
      }),
      "utf8",
    )
    .digest("hex");
}

function resultValue(result: LedgerCommandResult): unknown {
  if (result.kind === "success") return result.value;
  if (result.kind === "not-found") throw new HouseholdCommandRejection("TRANSACTION_NOT_FOUND");
  throw new HouseholdCommandRejection(result.code, result.kind === "retryable-failure");
}

function commandsFor(
  database: firestore.Firestore,
  context: HouseholdCommandExecutionContext,
  options: { checkCategory?: boolean; rememberForNextTime?: boolean } = {},
) {
  const verifiedActor = writableActor(context);
  const { householdId, actingMemberId } = verifiedActor;
  const commands = createBasicLedgerCommands({
    repository: new FirebaseLedgerCommandRepository(
      database,
      verifiedActor,
      receiptPayloadHash(context),
      options.rememberForNextTime
        ? createFirebaseRememberMerchantRuleParticipant(database, actingMemberId)
        : undefined,
    ),
    // 도메인에서 카테고리 검증을 요청할 때만 읽고, 대상이 아닌 명령은 허용하지 않습니다.
    categories: {
      isUsable: async (categoryId) => options.checkCategory === true &&
        (await readUsableCategoryIds(database, householdId)).has(categoryId),
    },
    clock: { now: () => context.requestedAt },
    idGenerator: { next: manualLedgerTransactionId },
  });
  return { commands, actor: { householdId, actingMemberId } };
}

export function createLedgerHouseholdCommandHandlers(
  database: firestore.Firestore,
): ReadonlyMap<string, HouseholdCommandHandler> {
  return new Map<string, HouseholdCommandHandler>([
    [
      "ledger.record-manual-transaction.v1",
      {
        requiresHouseholdWrite: true,
        idempotencyBoundary: "domain-command-id",
        async execute(context) {
          const payload = record(context.envelope.payload);
          const transactionType = transactionTypeValue(payload);
          const { commands, actor } = commandsFor(database, context, {
            checkCategory: transactionType === "expense",
          });
          const amountInWon = numberValue(payload, "amountInWon");
          const accountingDate = stringValue(payload, "accountingDate");
          const memo = optionalString(payload, "memo");
          const result =
            transactionType === "income"
              ? await commands.recordManualIncome({
                  commandId: context.envelope.commandId,
                  actor,
                  itemName: stringValue(payload, "itemName"),
                  amountInWon,
                  accountingDate,
                  ...(memo === undefined ? {} : { memo }),
                })
              : await commands.recordManualExpense({
                  commandId: context.envelope.commandId,
                  actor,
                  merchant: stringValue(payload, "merchant"),
                  amountInWon,
                  categoryId: stringValue(payload, "categoryId"),
                  ...(payload.tags === undefined ? {} : { tags: optionalTags(payload) }),
                  accountingDate,
                  ...(memo === undefined ? {} : { memo }),
                });
          return resultValue(result);
        },
      },
    ],
    [
      "ledger.update-transaction.v1",
      {
        requiresHouseholdWrite: true,
        idempotencyBoundary: "domain-command-id",
        async execute(context) {
          const payload = record(context.envelope.payload);
          const patch = record(payload.patch);
          if (patch.tags !== undefined) patch.tags = optionalTags(patch);
          if (payload.rememberForNextTime !== undefined && typeof payload.rememberForNextTime !== "boolean") {
            throw new HouseholdCommandRejection("REMEMBER_INVALID");
          }
          if (payload.rememberForNextTime === true && typeof patch.categoryId !== "string") {
            throw new HouseholdCommandRejection("CATEGORY_REQUIRED");
          }
          const { commands, actor } = commandsFor(database, context, {
            checkCategory: patch.categoryId !== undefined,
            rememberForNextTime: payload.rememberForNextTime === true,
          });
          return resultValue(
            await commands.update({
              commandId: context.envelope.commandId,
              actor,
              transactionId: stringValue(payload, "transactionId"),
              expectedVersion: numberValue(payload, "expectedVersion"),
              patch: patch as Parameters<typeof commands.update>[0]["patch"],
            }),
          );
        },
      },
    ],
    [
      "ledger.change-transaction-category.v1",
      {
        requiresHouseholdWrite: true,
        idempotencyBoundary: "domain-command-id",
        async execute(context) {
          const payload = record(context.envelope.payload);
          const { commands, actor } = commandsFor(database, context, {
            checkCategory: true,
            rememberForNextTime: payload.rememberForNextTime === true,
          });
          return resultValue(
            await commands.update({
              commandId: context.envelope.commandId,
              actor,
              transactionId: stringValue(payload, "transactionId"),
              expectedVersion: numberValue(payload, "expectedVersion"),
              patch: { categoryId: stringValue(payload, "categoryId") },
            }),
          );
        },
      },
    ],
    [
      "ledger.delete-transaction.v1",
      {
        requiresHouseholdWrite: true,
        idempotencyBoundary: "domain-command-id",
        async execute(context) {
          const payload = record(context.envelope.payload);
          const { commands, actor } = commandsFor(database, context);
          return resultValue(
            await commands.delete({
              commandId: context.envelope.commandId,
              actor,
              transactionId: stringValue(payload, "transactionId"),
              expectedVersion: numberValue(payload, "expectedVersion"),
            }),
          );
        },
      },
    ],
    [
      "ledger.request-notification.v1",
      {
        requiresHouseholdWrite: true,
        async execute(context) {
          const payload = record(context.envelope.payload);
          const { commands, actor } = commandsFor(database, context);
          const transactionId = stringValue(payload, "transactionId");
          const result = resultValue(
            await commands.requestNotification({
              commandId: context.envelope.commandId,
              actor,
              transactionId,
              expectedVersion: numberValue(payload, "expectedVersion"),
            }),
          );
          if (isDeviceOnlyHousehold(actor.householdId)) {
            const { dispatchDeviceNotification } = await import("../firebaseNotificationOutbox");
            await dispatchDeviceNotification(actor.householdId, ledgerCommandEventId(actor.householdId, context.envelope.commandId), transactionId);
          }
          return result;
        },
      },
    ],
    ...ledgerItemSplitHandlers(database),
    ...ledgerMonthlySplitHandlers(database),
    ...ledgerMergeHandlers(database),
  ]);
}
