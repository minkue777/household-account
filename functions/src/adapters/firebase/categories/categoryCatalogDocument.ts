import type * as firestore from "firebase-admin/firestore";

import type { CategoryEntity } from "../../../contexts/household-finance/categories-budget/domain/model/categoryCatalog";
import { isDeviceOnlyHousehold } from "../privacy/deviceOnly";

/** Category Catalog is one aggregate; aliases only bridge historical physical IDs. */
export interface CategoryCatalogDocument {
  readonly categories: readonly CategoryEntity[];
  readonly defaultCategoryId: string | null;
  readonly catalogVersion: number;
  readonly categoryAliases: Readonly<Record<string, string>>;
}

export function categoryCatalogReference(database: firestore.Firestore, householdId: string) {
  return database.collection("households").doc(householdId).collection("categoryCatalog").doc("current");
}

// 구버전 앱과 등록 확인은 기존 암호문을 사용합니다. 분류에는 예산과 알 수 없는 필드를 복제하지 않습니다.
export function categoryOptions(categories: readonly CategoryEntity[]) {
  return categories.map(({ categoryId, name, color, state, sortOrder, version }) =>
    ({ categoryId, name, color, state, sortOrder, version }));
}

export function categoryDisplayDocument(data: firestore.DocumentData, householdId: string) {
  if (!isDeviceOnlyHousehold(householdId) || data.categoryOptions === undefined) return;
  if (!Array.isArray(data.categoryOptions) || data.categoryOptionsVersion !== data.catalogVersion) {
    throw new Error("CATEGORY_OPTIONS_INVALID");
  }
  const { schemaVersion, defaultCategoryId, catalogVersion, categoryAliases } = data;
  // 기존 카탈로그 검증을 통과한 표시용 정보만 내립니다. 예산 변경에는 사용하지 않습니다.
  return { schemaVersion, householdId: data.householdId, defaultCategoryId, catalogVersion, categoryAliases,
    categories: categoryOptions(data.categoryOptions).map(row => ({ ...row, budgetInWon: null })) };
}

export function readCategoryCatalogDocument(
  data: FirebaseFirestore.DocumentData | undefined,
  householdId: string,
): CategoryCatalogDocument {
  if (data === undefined) return { categories: [], defaultCategoryId: null, catalogVersion: 0, categoryAliases: {} };
  const invalid = (): never => { throw new Error("CATEGORY_CATALOG_INVALID"); };
  if (data.schemaVersion !== 1 || data.householdId !== householdId || !Array.isArray(data.categories)
    || !Number.isSafeInteger(data.catalogVersion) || data.catalogVersion < 0) return invalid();
  const ids = new Set<string>();
  const categories: CategoryEntity[] = data.categories.map((entry: unknown) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return invalid();
    const category = entry as Record<string, unknown>;
    if (typeof category.categoryId !== "string" || !category.categoryId.trim() || ids.has(category.categoryId)
      || typeof category.name !== "string" || !category.name.trim()
      || typeof category.color !== "string" || !/^#[0-9a-fA-F]{6}$/.test(category.color)
      || !(category.budgetInWon === null || (Number.isSafeInteger(category.budgetInWon) && (category.budgetInWon as number) >= 0))
      || !["active", "archive-pending", "archived"].includes(category.state as string)
      || !Number.isSafeInteger(category.sortOrder) || (category.sortOrder as number) < 0
      || !Number.isSafeInteger(category.version) || (category.version as number) < 1) return invalid();
    ids.add(category.categoryId);
    return category as unknown as CategoryEntity;
  });
  if (!(data.defaultCategoryId === null || (typeof data.defaultCategoryId === "string"
    && categories.some(category => category.categoryId === data.defaultCategoryId && category.state === "active")))) return invalid();
  const aliases = data.categoryAliases ?? {};
  if (typeof aliases !== "object" || aliases === null || Array.isArray(aliases)
    || Object.entries(aliases).some(([alias, id]) => !alias || typeof id !== "string" || !ids.has(id)
      || (ids.has(alias) && alias !== id))) return invalid();
  return { categories, defaultCategoryId: data.defaultCategoryId, catalogVersion: data.catalogVersion, categoryAliases: aliases };
}

export function resolveCatalogCategoryId(catalog: CategoryCatalogDocument, identifier: string): string | undefined {
  return catalog.categories.some(category => category.categoryId === identifier)
    ? identifier : Object.prototype.hasOwnProperty.call(catalog.categoryAliases, identifier)
      ? catalog.categoryAliases[identifier] : undefined;
}
