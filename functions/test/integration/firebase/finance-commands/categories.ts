import type { Firestore } from "firebase-admin/firestore";
import { expect } from "vitest";
import { categoryCatalogDocument } from "../../../support/category-catalog-document";
import { createCategoryHouseholdCommandHandlers } from "../../../../src/bootstrap/commands/categoryHouseholdCommandHandlers";
import { execute, HOUSEHOLD_ID } from "./commandFixture";

export async function updateCategoryCatalog(database: Firestore) {
  const handlers = createCategoryHouseholdCommandHandlers(database);
  const confirmed = async (name: string, id: string, payload: Record<string, unknown>) => {
    const result = await execute(handlers, name, id, payload) as { categoryId?: string; catalogVersion: number };
    const saved = (await database.doc(`households/${HOUSEHOLD_ID}/categoryCatalog/current`).get()).data()!;
    expect(result.catalogVersion).toBe(saved.catalogVersion);
    return result;
  };
  const first = (await confirmed("category.create.v1", "category-create-1", {
    category: {
      key: "client-key-1",
      label: "생활비",
      color: "#123456",
      budget: 100_000,
      order: 0,
      isActive: true,
    },
  })) as { categoryId: string };
  const second = (await confirmed("category.create.v1", "category-create-2", {
    category: {
      key: "client-key-2",
      label: "취미",
      color: "#654321",
      budget: null,
      order: 1,
      isActive: true,
    },
  })) as { categoryId: string };

  await confirmed("category.set-default.v1", "category-default-1", {
    expectedCatalogVersion: 2,
    categoryId: first.categoryId,
  });
  await confirmed("category.update.v1", "category-update-1", {
    expectedVersion: 1,
    categoryId: second.categoryId,
    changes: { label: "여가", color: "#ABCDEF" },
  });
  await confirmed("category.set-budget.v1", "category-budget-1", {
    expectedVersion: 2,
    categoryId: second.categoryId,
    budget: 55_000,
  });
  await confirmed("category.reorder.v1", "category-reorder-1", {
    expectedCatalogVersion: 5,
    categories: [
      { categoryId: second.categoryId, order: 0 },
      { categoryId: first.categoryId, order: 1 },
    ],
  });
  await confirmed("category.archive.v1", "category-archive-1", {
    expectedVersion: 4,
    categoryId: second.categoryId,
  });

  const replayPayload = { category: { key: "client-key-1", label: "생활비", color: "#123456", budget: 100_000, order: 0, isActive: true } };
  expect(await execute(handlers, "category.create.v1", "category-create-1", replayPayload)).toEqual(first);
  const receipts = database.collection("commandReceipts").doc("household-finance-category-catalog").collection("receipts");
  const receipt = (await receipts.get()).docs.find(doc => doc.data().result?.value?.categoryId === first.categoryId
    && doc.data().result?.catalogVersion === 1)!;
  const oldResult = { ...receipt.data().result };
  delete oldResult.catalogVersion;
  await receipt.ref.update({ result: oldResult });
  expect(await execute(handlers, "category.create.v1", "category-create-1", replayPayload)).toEqual({ categoryId: first.categoryId });
  expect((await receipt.ref.get()).data()?.result).toEqual(oldResult);

  const household = database.collection("households").doc(HOUSEHOLD_ID);
  const catalog = (await household.collection("categoryCatalog").doc("current").get()).data()!;
  expect(catalog.defaultCategoryId).toBe(first.categoryId);
  expect(catalog.categories.find((category: { categoryId: string }) => category.categoryId === second.categoryId)).toMatchObject({
    name: "여가",
    color: "#ABCDEF",
    budgetInWon: 55_000,
    state: "archived",
    sortOrder: 0,
  });
  const legacyProjection = (
    await database
      .collection("categories")
      .where("householdId", "==", HOUSEHOLD_ID)
      .get()
  );
  expect(legacyProjection.empty).toBe(true);
  expect((await household.collection("categories").get()).empty).toBe(true);
  expect((await household.collection("categorySettings").get()).empty).toBe(true);
  expect((await household.collection("categoryArchiveProcesses").get()).size).toBe(1);
  expect(
    (
      await database
        .collection("commandReceipts")
        .doc("household-finance-category-catalog")
        .collection("receipts")
        .get()
    ).size,
  ).toBe(8);
}

export async function editMigratedCategory(database: Firestore) {
  await database.collection("categories").doc("legacy-category-document").set({
    householdId: HOUSEHOLD_ID,
    key: "legacy-category-key",
    label: "기존 이름",
    color: "#111111",
    budget: null,
    order: 0,
    isActive: true,
    isDefault: true,
  });
  await database.collection("households").doc(HOUSEHOLD_ID).collection("categoryCatalog").doc("current").set(
    categoryCatalogDocument(HOUSEHOLD_ID, [{ categoryId: "legacy-category-key", name: "기존 이름", color: "#111111" }], {
      defaultCategoryId: "legacy-category-key", categoryAliases: { "legacy-category-document": "legacy-category-key" },
    }),
  );
  const handlers = createCategoryHouseholdCommandHandlers(database);
  await execute(handlers, "category.update.v1", "legacy-category-update", {
    expectedVersion: 1,
    categoryId: "legacy-category-document",
    changes: { label: "바뀐 이름" },
  });
  expect(
    (await database.collection("categories").doc("legacy-category-document").get()).data(),
  ).toMatchObject({ key: "legacy-category-key", label: "기존 이름" });
  expect(
    await database.collection("categories").doc("legacy-category-key").get(),
  ).toMatchObject({ exists: false });
  expect(
    (
      await database
        .collection("households")
        .doc(HOUSEHOLD_ID)
        .collection("categoryCatalog")
        .doc("current")
        .get()
    ).data(),
  ).toMatchObject({ categories: [{ categoryId: "legacy-category-key", name: "바뀐 이름", version: 2 }],
    categoryAliases: { "legacy-category-document": "legacy-category-key" } });
}
