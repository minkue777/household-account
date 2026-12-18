import type * as firestore from "firebase-admin/firestore";
import { readCategoryDisplay } from "../categories/firebaseCategoryReferenceReader";

/** Category Catalog의 물리 경로를 Payment Configuration Application에서 격리합니다. */
export class FirebasePaymentConfigurationReferenceReader {
  constructor(private readonly database: firestore.Firestore) {}

  async isCategoryAvailable(
    householdId: string,
    categoryId: string,
  ): Promise<boolean> {
    const catalog = await readCategoryDisplay(this.database, householdId);
    const stableId = catalog.categoryAliases[categoryId] ?? categoryId;
    return catalog.categories.some((category) => category.categoryId === stableId && category.state === "active");
  }
}
