import { createHash } from "node:crypto";
import { validateExpenseTags } from "../../contexts/household-finance/ledger/domain/policies/expenseTags";

import type * as firestore from "firebase-admin/firestore";

import { FirebaseLedgerCommandRepository, manualLedgerTransactionId } from "../../adapters/firebase/ledger/firebaseLedgerCommandRepository";
import { readUsableCategoryIds } from "../../adapters/firebase/categories/firebaseCategoryReferenceReader";
import { createFirebaseRememberMerchantRuleParticipant } from "../../adapters/firebase/payment-configuration/firebaseRememberMerchantRuleParticipant";
import { FirebaseMonthlySplitLifecycleStore } from "../../adapters/firebase/ledger/firebaseMonthlySplitLifecycleStore";
import { FirebaseItemSplitStore } from "../../adapters/firebase/ledger/firebaseItemSplitStore";
import { FirebaseTransformationLineageStore } from "../../adapters/firebase/ledger/firebaseTransformationLineageStore";
import { createBasicLedgerCommands } from "../../contexts/household-finance/ledger/application/commands/basicLedgerService";
import { createMonthlySplitLifecycleCommands } from "../../contexts/household-finance/ledger/application/commands/monthlySplitLifecycleService";
import { createItemSplitRestorationCommands } from "../../contexts/household-finance/ledger/application/commands/itemSplitRestorationService";
import { createLedgerTransformationCommands } from "../../contexts/household-finance/ledger/application/commands/transformationLineageService";
import type {
  LedgerTransformationResult,
  LedgerTransformationTransaction,
} from "../../contexts/household-finance/ledger/domain/model/transformationLineage";
import type { LedgerCommandResult } from "../../contexts/household-finance/ledger/domain/model/ledgerTransaction";
import {
  HouseholdCommandRejection,
  type HouseholdCommandExecutionContext,
  type HouseholdCommandHandler,
} from "./householdCommand";

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new HouseholdCommandRejection("INVALID_PAYLOAD");
  }
  return value as Record<string, unknown>;
}

function stringValue(payload: Record<string, unknown>, field: string): string {
  const value = payload[field];
  if (typeof value !== "string") {
    throw new HouseholdCommandRejection(`${field.toUpperCase()}_REQUIRED`);
  }
  return value;
}

function numberValue(payload: Record<string, unknown>, field: string): number {
  const value = payload[field];
  if (typeof value !== "number") {
    throw new HouseholdCommandRejection(`${field.toUpperCase()}_REQUIRED`);
  }
  return value;
}

function optionalString(
  payload: Record<string, unknown>,
  field: string,
): string | undefined {
  const value = payload[field];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new HouseholdCommandRejection(`${field.toUpperCase()}_INVALID`);
  }
  return value;
}

function optionalTags(payload: Record<string, unknown>): string[] | undefined {
  if (payload.tags === undefined) return undefined;
  const result = validateExpenseTags(payload.tags);
  if (result.kind !== "valid") throw new HouseholdCommandRejection(result.code);
  return result.tags;
}

function itemDrafts(value: unknown) {
  if (!Array.isArray(value)) {
    throw new HouseholdCommandRejection("ITEMS_REQUIRED");
  }
  return value.map((raw) => {
    const item = record(raw);
    return {
      merchant: stringValue(item, "merchant"),
      amountInWon: numberValue(item, "amountInWon"),
      categoryId: stringValue(item, "categoryId"),
      memo: optionalString(item, "memo") ?? "",
      ...(item.tags === undefined ? {} : { tags: optionalTags(item) }),
    };
  });
}

function versionMap(value: unknown): Readonly<Record<string, number>> {
  const input = record(value);
  const entries = Object.entries(input);
  if (
    entries.length === 0 ||
    entries.some(
      ([transactionId, version]) =>
        transactionId.trim() === "" ||
        typeof version !== "number" ||
        !Number.isSafeInteger(version) ||
        version < 1,
    )
  ) {
    throw new HouseholdCommandRejection("EXPECTED_VERSIONS_INVALID");
  }
  return Object.fromEntries(entries) as Readonly<Record<string, number>>;
}

function actor(context: HouseholdCommandExecutionContext) {
  if (context.actor === undefined) {
    throw new HouseholdCommandRejection("HOUSEHOLD_FORBIDDEN");
  }
  return {
    householdId: context.actor.householdId,
    actingMemberId: context.actor.actingMemberId,
  };
}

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
  if (result.kind === "retryable-failure") {
    throw new HouseholdCommandRejection(result.code, true);
  }
  if (result.kind === "conflict") {
    throw new HouseholdCommandRejection(result.code);
  }
  if (result.kind === "validation-error") {
    throw new HouseholdCommandRejection(result.code);
  }
  throw new HouseholdCommandRejection("TRANSACTION_NOT_FOUND");
}

function transformationResultValue(result: LedgerTransformationResult) {
  if (result.kind === "success") return result.transactionIds;
  throw new HouseholdCommandRejection(
    result.code,
    result.kind === "retryable-failure",
  );
}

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

async function activeCategories(
  database: firestore.Firestore,
  householdId: string,
): Promise<ReadonlySet<string>> {
  return readUsableCategoryIds(database, householdId);
}

function writableActor(context: HouseholdCommandExecutionContext) {
  if (context.actor?.principalUid !== context.principalUid ||
      context.actor.householdId !== context.envelope.householdId ||
      !context.actor.capabilities.includes("household.write")) {
    throw new HouseholdCommandRejection("HOUSEHOLD_FORBIDDEN");
  }
  return context.actor;
}

function commandsFor(
  database: firestore.Firestore,
  context: HouseholdCommandExecutionContext,
  categories?: ReadonlySet<string> | (() => Promise<ReadonlySet<string>>),
  rememberForNextTime = false,
) {
  const verifiedActor = writableActor(context);
  return createBasicLedgerCommands({
    repository: new FirebaseLedgerCommandRepository(
      database,
      verifiedActor,
      receiptPayloadHash(context),
      rememberForNextTime ? createFirebaseRememberMerchantRuleParticipant(database, verifiedActor.actingMemberId) : undefined,
    ),
    // categoryId가 명령 payload에 없으면 domain policy도 이 포트를 호출하지
    // 않습니다. 메모/금액 수정과 삭제가 카테고리 전체 조회를 선행하지 않도록
    // 카탈로그를 생략하되, 예상 밖 호출은 허용하지 않는 보수적 policy를 둡니다.
    categories: {
      isUsable: (categoryId) => typeof categories === "function"
        ? categories().then((catalog) => catalog.has(categoryId))
        : categories?.has(categoryId) ?? false,
    },
    clock: { now: () => context.requestedAt },
    idGenerator: { next: manualLedgerTransactionId },
  });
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
          const transactionType = stringValue(payload, "transactionType");
          if (transactionType !== "expense" && transactionType !== "income") {
            throw new HouseholdCommandRejection("TRANSACTION_TYPE_INVALID");
          }
          const categories =
            transactionType === "income"
              ? undefined
              : () => activeCategories(database, actor(context).householdId);
          const commands = commandsFor(database, context, categories);
          const amountInWon = numberValue(payload, "amountInWon");
          const accountingDate = stringValue(payload, "accountingDate");
          const memo = optionalString(payload, "memo");
          const result =
            transactionType === "income"
              ? await commands.recordManualIncome({
                  commandId: context.envelope.commandId,
                  actor: actor(context),
                  itemName: stringValue(payload, "itemName"),
                  amountInWon,
                  accountingDate,
                  ...(memo === undefined ? {} : { memo }),
                })
              : await commands.recordManualExpense({
                  commandId: context.envelope.commandId,
                  actor: actor(context),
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
          if (payload.rememberForNextTime !== undefined && typeof payload.rememberForNextTime !== "boolean") throw new HouseholdCommandRejection("REMEMBER_INVALID");
          if (payload.rememberForNextTime === true && typeof patch.categoryId !== "string") throw new HouseholdCommandRejection("CATEGORY_REQUIRED");
          const categories =
            patch.categoryId === undefined
              ? undefined
              : () => activeCategories(database, actor(context).householdId);
          const commands = commandsFor(database, context, categories, payload.rememberForNextTime === true);
          return resultValue(
            await commands.update({
              commandId: context.envelope.commandId,
              actor: actor(context),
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
          const commands = commandsFor(
            database,
            context,
            () => activeCategories(database, actor(context).householdId),
            payload.rememberForNextTime === true,
          );
          return resultValue(
            await commands.update({
              commandId: context.envelope.commandId,
              actor: actor(context),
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
          const commands = commandsFor(database, context);
          return resultValue(
            await commands.delete({
              commandId: context.envelope.commandId,
              actor: actor(context),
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
          const commands = commandsFor(database, context);
          return resultValue(
            await commands.requestNotification({
              commandId: context.envelope.commandId,
              actor: actor(context),
              transactionId: stringValue(payload, "transactionId"),
              expectedVersion: numberValue(payload, "expectedVersion"),
            }),
          );
        },
      },
    ],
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
          const items = itemDrafts(operation?.items ?? payload.items);
          const baseDraftValue = operation?.baseDraft;
          const baseDraft =
            baseDraftValue === undefined
              ? undefined
              : (() => {
                  const draft = record(baseDraftValue);
                  return {
                    merchant: stringValue(draft, "merchant"),
                    amountInWon: numberValue(draft, "amountInWon"),
                    categoryId: stringValue(draft, "categoryId"),
                    memo: optionalString(draft, "memo") ?? "",
                    ...(draft.tags === undefined ? {} : { tags: optionalTags(draft) }),
                  };
                })();
          const categories = await activeCategories(
            database,
            verifiedActor.householdId,
          );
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
          if (result.kind === "RetryableFailure") {
            throw new HouseholdCommandRejection(result.code, true);
          }
          throw new HouseholdCommandRejection(result.code);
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
    [
      "ledger.split-existing-transaction-monthly.v1",
      {
        requiresHouseholdWrite: true,
        async execute(context) {
          const payload = record(context.envelope.payload);
          const verifiedActor = writableActor(context);
          const result = await createMonthlySplitLifecycleCommands({
            store: new FirebaseMonthlySplitLifecycleStore(
              database,
              verifiedActor,
              context.requestedAt,
            ),
          }).splitExisting({
            operationKey: context.envelope.commandId,
            actor: verifiedActor,
            transactionId: stringValue(payload, "transactionId"),
            expectedVersion: numberValue(payload, "expectedVersion"),
            months: numberValue(payload, "months"),
          });
          if (result.kind !== "success") {
            throw new HouseholdCommandRejection(
              result.code,
              result.kind === "retryable-failure",
            );
          }
          return {
            transactionIds: result.transactionIds,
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
          const transactionType = stringValue(payload, "transactionType");
          if (transactionType !== "expense" && transactionType !== "income") {
            throw new HouseholdCommandRejection("TRANSACTION_TYPE_INVALID");
          }
          const categoryId =
            transactionType === "income"
              ? "etc"
              : stringValue(payload, "categoryId");
          if (transactionType === "expense") {
            const categories = await activeCategories(
              database,
              verifiedActor.householdId,
            );
            if (!categories.has(categoryId)) {
              throw new HouseholdCommandRejection("CATEGORY_NOT_USABLE");
            }
          }
          const memo = optionalString(payload, "memo");
          const merchant =
            transactionType === "income"
              ? "수입"
              : stringValue(payload, "merchant");
          const result = await createMonthlySplitLifecycleCommands({
            store: new FirebaseMonthlySplitLifecycleStore(
              database,
              verifiedActor,
              context.requestedAt,
            ),
          }).splitNewManual({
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
          if (result.kind !== "success") {
            throw new HouseholdCommandRejection(
              result.code,
              result.kind === "retryable-failure",
            );
          }
          return {
            transactionIds: result.transactionIds,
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
          const result = await createMonthlySplitLifecycleCommands({
            store: new FirebaseMonthlySplitLifecycleStore(
              database,
              verifiedActor,
              context.requestedAt,
            ),
          }).collapse({
            operationKey: context.envelope.commandId,
            groupId: stringValue(payload, "splitGroupId"),
            expectedVersions: versionMap(payload.expectedVersions),
          });
          if (result.kind !== "success") {
            throw new HouseholdCommandRejection(
              result.code,
              result.kind === "retryable-failure",
            );
          }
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
          const result = await createMonthlySplitLifecycleCommands({
            store: new FirebaseMonthlySplitLifecycleStore(
              database,
              verifiedActor,
              context.requestedAt,
            ),
          }).reconfigure({
            operationKey: context.envelope.commandId,
            groupId: splitGroupId,
            months: numberValue(payload, "months"),
            expectedVersions: versionMap(payload.expectedVersions),
          });
          if (result.kind !== "success") {
            throw new HouseholdCommandRejection(
              result.code,
              result.kind === "retryable-failure",
            );
          }
          return { splitGroupId };
        },
      },
    ],
    [
      "ledger.merge-transactions.v1",
      {
        requiresHouseholdWrite: true,
        async execute(context) {
          const payload = record(context.envelope.payload);
          const verifiedActor = writableActor(context);
          const targetTransactionId = stringValue(
            payload,
            "targetTransactionId",
          );
          const sourceTransactionId = stringValue(
            payload,
            "sourceTransactionId",
          );
          if (targetTransactionId === sourceTransactionId) {
            throw new HouseholdCommandRejection("MERGE_LEAF_OVERLAP");
          }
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
          const transaction =
            result.transactions?.find(
              (candidate) =>
                candidate.transactionId === mergedTransactionId,
            ) ??
            (
              await store.load({ transactionIds: [mergedTransactionId] })
            ).transactions.find(
              (candidate) =>
                candidate.transactionId === mergedTransactionId,
            );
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
          const transactionIds = transformationResultValue(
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
  ]);
}
