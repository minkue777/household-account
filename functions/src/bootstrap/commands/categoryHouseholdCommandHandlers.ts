import { createHash } from "node:crypto";

import type * as firestore from "firebase-admin/firestore";

import { type CategoryCatalogDocument, categoryCatalogReference, readCategoryCatalogDocument, resolveCatalogCategoryId } from "../../adapters/firebase/categories/categoryCatalogDocument";
import { FirebaseCategoryCatalogStore } from "../../adapters/firebase/categories/firebaseCategoryCatalogStore";
import { createFirebaseRecurringCategoryRemapper } from "../../adapters/firebase/recurring/firebaseRecurringCategoryRemapper";
import { createFirebaseMerchantRuleCategoryRemapper } from "../../adapters/firebase/payment-configuration/firebaseMerchantRuleCategoryRemapper";
import { createCategoryCatalogApplication } from "../../contexts/household-finance/categories-budget/application/categoryCatalogApplication";
import type { CategoryResult } from "../../contexts/household-finance/categories-budget/application/ports/in/categoryCatalogInputPort";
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

function budgetValue(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== "number") {
    throw new HouseholdCommandRejection("BUDGET_INVALID");
  }
  return value;
}

function expectedVersion(payload: Record<string, unknown>, field = "expectedVersion"): number {
  const value = payload[field];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < (field === "expectedCatalogVersion" ? 0 : 1)) throw new HouseholdCommandRejection("EXPECTED_VERSION_REQUIRED");
  return value;
}

function actor(context: HouseholdCommandExecutionContext) {
  if (context.actor === undefined) {
    throw new HouseholdCommandRejection("HOUSEHOLD_FORBIDDEN");
  }
  return context.actor;
}

function fingerprint(payload: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(payload), "utf8")
    .digest("hex");
}

function stableId(prefix: string, commandId: string): string {
  return `${prefix}-${createHash("sha256")
    .update(commandId, "utf8")
    .digest("base64url")
    .slice(0, 22)}`;
}

function completedResult<T>(result: CategoryResult<T>): { value: T; catalogVersion?: number } {
  if (result.kind === "success" || result.kind === "already-processed") return result;
  if (result.kind === "accepted") throw new HouseholdCommandRejection("CATEGORY_COMMAND_INCOMPLETE", true);
  throw new HouseholdCommandRejection(result.code, result.kind === "retryable-failure");
}

function confirmation(result: { catalogVersion?: number }) {
  // 이전 receipt에는 확정 버전이 없습니다. 재전송 결과에 현재 버전을 끼워 넣지 않습니다.
  return result.catalogVersion === undefined ? {} : { catalogVersion: result.catalogVersion };
}

function applicationFor(
  database: firestore.Firestore,
  context: HouseholdCommandExecutionContext,
) {
  const verifiedActor = actor(context);
  const store = new FirebaseCategoryCatalogStore(database, {
    householdId: verifiedActor.householdId,
    principalUid: context.principalUid,
    commandId: context.envelope.commandId,
    payloadFingerprint: fingerprint(context.envelope.payload),
    requestedAt: context.requestedAt,
    includeArchiveProcesses: context.envelope.command === "category.archive.v1",
  });
  return createCategoryCatalogApplication({
    store,
    ids: {
      nextCategoryId: (commandKey) => stableId("category", commandKey),
      archiveProcessId: (commandKey) => stableId("category-archive", commandKey),
    },
    referenceRemapper: {
      ...createFirebaseRecurringCategoryRemapper(database, verifiedActor.householdId),
      ...createFirebaseMerchantRuleCategoryRemapper(database, verifiedActor.householdId),
    },
  });
}

async function readCatalog(database: firestore.Firestore, householdId: string) {
  const snapshot = await categoryCatalogReference(database, householdId).get();
  return readCategoryCatalogDocument(snapshot.data(), householdId);
}

function resolveCategory(catalog: CategoryCatalogDocument, identifier: string) {
  const id = resolveCatalogCategoryId(catalog, identifier);
  const category = catalog.categories.find(item => item.categoryId === id);
  if (!category) throw new HouseholdCommandRejection("CATEGORY_NOT_FOUND");
  return category;
}

export function createCategoryHouseholdCommandHandlers(
  database: firestore.Firestore,
): ReadonlyMap<string, HouseholdCommandHandler> {
  return new Map<string, HouseholdCommandHandler>([
    [
      "category.create.v1",
      {
        async execute(context) {
          const payload = record(context.envelope.payload);
          const category = record(payload.category);
          const application = applicationFor(database, context);
          const result = completedResult(
            await application.createCategory({
              commandKey: context.envelope.commandId,
              name: stringValue(category, "label"),
              color: stringValue(category, "color"),
              budgetInWon:
                category.budget === undefined ? null : budgetValue(category.budget),
            }),
          );
          return { categoryId: result.value.categoryId, ...confirmation(result) };
        },
      },
    ],
    [
      "category.update.v1",
      {
        async execute(context) {
          const payload = record(context.envelope.payload);
          const changes = record(payload.changes);
          const application = applicationFor(database, context);
          const householdId = actor(context).householdId;
          const category = resolveCategory(
            await readCatalog(database, householdId),
            stringValue(payload, "categoryId"),
          );
          const result = completedResult(
            await application.updateCategory({
              commandKey: context.envelope.commandId,
              categoryId: category.categoryId,
              expectedVersion: expectedVersion(payload),
              name:
                changes.label === undefined
                  ? category.name
                  : stringValue(changes, "label"),
              color:
                changes.color === undefined
                  ? category.color
                  : stringValue(changes, "color"),
              budgetInWon:
                changes.budget === undefined
                  ? category.budgetInWon
                  : budgetValue(changes.budget),
            }),
          );
          return confirmation(result);
        },
      },
    ],
    [
      "category.archive.v1",
      {
        async execute(context) {
          const payload = record(context.envelope.payload);
          const application = applicationFor(database, context);
          const householdId = actor(context).householdId;
          const category = resolveCategory(
            await readCatalog(database, householdId),
            stringValue(payload, "categoryId"),
          );
          const archive = await application.archiveCategory({
              commandKey: context.envelope.commandId,
              categoryId: category.categoryId,
              expectedVersion: expectedVersion(payload),
            });
          if (archive.kind === "accepted") {
            const completion = applicationFor(database, { ...context, envelope: { ...context.envelope, commandId: `${context.envelope.commandId}:complete` } });
            const result = completedResult(await completion.completeArchive(archive.processId));
            return confirmation(result);
          }
          return confirmation(completedResult(archive));
        },
      },
    ],
    [
      "category.set-budget.v1",
      {
        async execute(context) {
          const payload = record(context.envelope.payload);
          const application = applicationFor(database, context);
          const householdId = actor(context).householdId;
          const category = resolveCategory(
            await readCatalog(database, householdId),
            stringValue(payload, "categoryId"),
          );
          const result = completedResult(
            await application.updateCategory({
              commandKey: context.envelope.commandId,
              categoryId: category.categoryId,
              expectedVersion: expectedVersion(payload),
              name: category.name,
              color: category.color,
              budgetInWon: budgetValue(payload.budget),
            }),
          );
          return confirmation(result);
        },
      },
    ],
    [
      "category.reorder.v1",
      {
        async execute(context) {
          const payload = record(context.envelope.payload);
          if (!Array.isArray(payload.categories)) {
            throw new HouseholdCommandRejection("CATEGORIES_REQUIRED");
          }
          const ordered = payload.categories
            .map((value) => {
              const item = record(value);
              const order = item.order;
              if (typeof order !== "number" || !Number.isInteger(order)) {
                throw new HouseholdCommandRejection("ORDER_INVALID");
              }
              return {
                categoryId: stringValue(item, "categoryId"),
                order,
              };
            })
            .sort((left, right) => left.order - right.order);
          if (new Set(ordered.map(({ order }) => order)).size !== ordered.length) {
            throw new HouseholdCommandRejection("ORDER_DUPLICATED");
          }
          const application = applicationFor(database, context);
          const catalog = await readCatalog(database, actor(context).householdId);
          const orderedCategoryIds = ordered.map(({ categoryId }) => resolveCategory(catalog, categoryId).categoryId);
          const result = completedResult(
            await application.reorder({
              commandKey: context.envelope.commandId,
              expectedCatalogVersion: expectedVersion(payload, "expectedCatalogVersion"),
              orderedCategoryIds,
            }),
          );
          return confirmation(result);
        },
      },
    ],
    [
      "category.set-default.v1",
      {
        async execute(context) {
          const payload = record(context.envelope.payload);
          const application = applicationFor(database, context);
          const category = resolveCategory(
            await readCatalog(database, actor(context).householdId),
            stringValue(payload, "categoryId"),
          );
          const result = completedResult(
            await application.setDefault({
              commandKey: context.envelope.commandId,
              categoryId: category.categoryId,
              expectedCatalogVersion: expectedVersion(payload, "expectedCatalogVersion"),
            }),
          );
          return confirmation(result);
        },
      },
    ],
  ]);
}
