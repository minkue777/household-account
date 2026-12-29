import { subscribeWithInitialHomeRead } from '@/platform/read-model/initialHomeRead';
import {
  doc,
  onDocumentSnapshot as onSnapshot,
  db,
} from '@/platform/read-model/firestoreReadModel';
import { CategoryDocument } from '@/types/category';
import { getClientSessionScope, type ClientSessionScope } from '@/composition/clientSessionScope';
import { recordClientStartupTiming } from '@/platform/performance/clientStartupDiagnostics';

export interface CategoryCatalogReadModel {
  categories: CategoryDocument[];
  catalogVersion: number;
  defaultCategoryId?: string;
}

function readCategoryCatalog(data: Record<string, unknown> | undefined, householdId: string): CategoryCatalogReadModel {
  if (!data) return { categories: [], catalogVersion: 0 };
  if (data.schemaVersion !== 1 || data.householdId !== householdId || !Array.isArray(data.categories)
    || !Number.isSafeInteger(data.catalogVersion) || (data.catalogVersion as number) < 0) {
    throw new Error('카테고리를 불러오지 못했습니다.');
  }
  const ids = new Set<string>();
  const categories = data.categories.map((entry: unknown): CategoryDocument => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('카테고리를 불러오지 못했습니다.');
    const category = entry as Record<string, unknown>;
    if (typeof category.categoryId !== 'string' || !category.categoryId || ids.has(category.categoryId)
      || typeof category.name !== 'string' || typeof category.color !== 'string'
      || !Number.isSafeInteger(category.version) || (category.version as number) < 1
      || !Number.isSafeInteger(category.sortOrder)
      || !(category.budgetInWon === null || Number.isSafeInteger(category.budgetInWon))
      || !['active', 'archive-pending', 'archived'].includes(category.state as string)) {
      throw new Error('카테고리를 불러오지 못했습니다.');
    }
    ids.add(category.categoryId);
    return {
      id: category.categoryId, key: category.categoryId, householdId,
      label: category.name, color: category.color, budget: category.budgetInWon as number | null,
      order: category.sortOrder as number, aggregateVersion: category.version as number,
      isDefault: category.categoryId === data.defaultCategoryId, isActive: category.state === 'active',
    };
  }).sort((left, right) => left.order - right.order || left.key.localeCompare(right.key));
  if (!(data.defaultCategoryId === null || (typeof data.defaultCategoryId === 'string'
    && categories.some(category => category.key === data.defaultCategoryId && category.isActive)))) {
    throw new Error('카테고리를 불러오지 못했습니다.');
  }
  return { categories, catalogVersion: data.catalogVersion as number,
    defaultCategoryId: typeof data.defaultCategoryId === 'string' ? data.defaultCategoryId : undefined };
}

export function subscribeToCategoryCatalog(
  householdId: string,
  callback: (catalog: CategoryCatalogReadModel) => void,
  onError?: (error: unknown) => void,
): () => void {
  if (!householdId) { onError?.(new Error('카테고리를 불러오지 못했습니다.')); return () => {}; }
  const scope = getClientSessionScope();
  let active = true;
  const reference = doc(db, 'households', householdId, 'categoryCatalog', 'current');
  const publish = (data: Record<string, unknown> | undefined) => callback(readCategoryCatalog(data, householdId));
  const unsubscribe = subscribeWithInitialHomeRead({
    source: 'categories', scope: scope?.householdId === householdId ? scope : undefined,
    read: async home => {
      if (home) return { data: () => home.catalog ?? undefined };
      const server = await import('@/platform/read-model/firestoreServerReadModel');
      return server.getDocFromServer(server.doc(server.db, 'households', householdId, 'categoryCatalog', 'current'), scope);
    },
    publish: snapshot => publish(snapshot.data()),
    listen: initial => {
      if (scope?.householdId === householdId) recordClientStartupTiming('categoriesListenStarted');
      return onSnapshot(reference, { includeMetadataChanges: true }, snapshot => {
        if (!active || getClientSessionScope() !== scope || snapshot.metadata.fromCache) return;
        if (scope?.householdId === householdId) recordClientStartupTiming('categoriesServerSnapshotReceived');
        try { publish(snapshot.data()); } catch (error) { onError?.(error); }
      }, error => { if (active && getClientSessionScope() === scope) onError?.(error); }, initial !== undefined);
    },
  });
  return () => { active = false; unsubscribe(); };
}

export async function readCategoryCatalogFromServer(scope: ClientSessionScope): Promise<CategoryCatalogReadModel> {
  const server = await import('@/platform/read-model/firestoreServerReadModel');
  if (getClientSessionScope() !== scope) throw new Error('CATEGORY_SESSION_CHANGED');
  const { householdId } = scope;
  const snapshot = await server.getDocFromServer(server.doc(server.db, 'households', householdId, 'categoryCatalog', 'current'));
  if (getClientSessionScope() !== scope) throw new Error('CATEGORY_SESSION_CHANGED');
  return readCategoryCatalog(snapshot.data(), householdId);
}
