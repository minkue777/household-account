import type * as firestore from "firebase-admin/firestore";
import { categoryCatalogReference, categoryDisplayDocument, readCategoryCatalogDocument } from "./categoryCatalogDocument";
import { isDeviceOnlyHousehold } from "../privacy/deviceOnly";
import { pendingDeviceClassification } from "../privacy/deviceWork";

export async function readPublicCategoryDisplay(
  database: firestore.Firestore, householdId: string, transaction?: firestore.Transaction,
) {
  if (!isDeviceOnlyHousehold(householdId)) return;
  const ref = categoryCatalogReference(database, householdId);
  const [snapshot] = await (transaction ?? database).getAll(ref, { fieldMask: [
    "householdId", "schemaVersion", "categoryOptions", "categoryOptionsVersion", "catalogVersion", "categoryAliases", "defaultCategoryId",
  ] });
  const data = snapshot.data();
  const display = data && categoryDisplayDocument(data, householdId);
  return display && readCategoryCatalogDocument(display, householdId);
}

export async function readCategoryDisplay(
  database: firestore.Firestore, householdId: string, transaction?: firestore.Transaction,
) {
  if (isDeviceOnlyHousehold(householdId) && !pendingDeviceClassification(householdId)) {
    const display = await readPublicCategoryDisplay(database, householdId, transaction);
    if (display) return display;
  }
  const ref = categoryCatalogReference(database, householdId);
  const full = await (transaction ? transaction.get(ref) : ref.get());
  return readCategoryCatalogDocument(full.data(), householdId);
}

/** Read the authoritative catalog once, preserving historical aliases for existing references. */
export async function readUsableCategoryIds(
  database: firestore.Firestore,
  householdId: string,
): Promise<ReadonlySet<string>> {
  const catalog = await readCategoryDisplay(database, householdId);
  const active = new Set(catalog.categories.filter(category => category.state === "active").map(category => category.categoryId));
  return new Set([...active, ...Object.entries(catalog.categoryAliases)
    .filter(([, categoryId]) => active.has(categoryId)).map(([alias]) => alias)]);
}
