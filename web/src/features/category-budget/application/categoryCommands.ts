import { getHouseholdCommandClient } from '@/composition/webCommandRuntime';
import { getClientSessionScope } from '@/composition/clientSessionScope';
import type { CategoryDocument } from '@/types/category';
import type { HouseholdCommandName, HouseholdCommandPayloads } from '@/platform/functions-api/householdCommandContract';

type CategoryCommand = Extract<HouseholdCommandName, `category.${string}`>;

async function execute<Name extends CategoryCommand>(
  householdId: string, command: Name, payload: HouseholdCommandPayloads[Name]
): Promise<number> {
  const scope = getClientSessionScope();
  if (scope?.householdId !== householdId) throw new Error('CATEGORY_SESSION_CHANGED');
  const result = await getHouseholdCommandClient().execute(command, payload, { householdId });
  if (getClientSessionScope() !== scope) throw new Error('CATEGORY_SESSION_CHANGED');
  if (result.catalogVersion !== undefined) {
    if (!Number.isSafeInteger(result.catalogVersion) || result.catalogVersion < 0) throw new Error('CATEGORY_VERSION_INVALID');
    return result.catalogVersion;
  }
  // 구 서버·receipt 응답에만 필요한 호환 조회입니다. 단계 수로 버전을 추정하지 않습니다.
  const { readCategoryCatalogFromServer } = await import('./categoryCatalog');
  return (await readCategoryCatalogFromServer(scope)).catalogVersion;
}

export const categoryCommands = {
  create(
    householdId: string,
    category: Omit<CategoryDocument, 'id' | 'householdId' | 'isDefault'>
  ): Promise<number> {
    return execute(householdId, 'category.create.v1', { category: { ...category } });
  },

  update(
    householdId: string,
    categoryId: string,
    changes: Partial<Omit<CategoryDocument, 'id' | 'householdId' | 'isDefault'>>,
    expectedVersion: number
  ): Promise<number> {
    return execute(householdId, 'category.update.v1', { categoryId, changes: { ...changes }, expectedVersion });
  },

  archive(householdId: string, categoryId: string, expectedVersion: number): Promise<number> {
    return execute(householdId, 'category.archive.v1', { categoryId, expectedVersion });
  },

  setBudget(householdId: string, categoryId: string, budget: number | null, expectedVersion: number): Promise<number> {
    return execute(householdId, 'category.set-budget.v1', { categoryId, budget, expectedVersion });
  },

  reorder(
    householdId: string,
    categories: ReadonlyArray<{ id: string; order: number }>,
    expectedCatalogVersion: number
  ): Promise<number> {
    return execute(householdId, 'category.reorder.v1', { categories: categories.map(({ id, order }) => ({ categoryId: id, order })), expectedCatalogVersion });
  },

  setDefault(householdId: string, categoryId: string, expectedCatalogVersion: number): Promise<number> {
    return execute(householdId, 'category.set-default.v1', { categoryId, expectedCatalogVersion });
  },
};
