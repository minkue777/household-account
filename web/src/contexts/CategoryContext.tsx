'use client';

import React, {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useState,
  useCallback,
  useMemo,
} from 'react';
import type { CategoryDocument } from '@/types/category';
import type { CategoryCatalogReadModel } from '@/features/category-budget/application/categoryCatalog';
import { getClientSessionScope } from '@/composition/clientSessionScope';
import { useHousehold } from '@/contexts/HouseholdContext';
import { categoryAccent } from '@/features/category-budget/categoryPalette';

interface CategoryContextType {
  categories: CategoryDocument[];
  catalogVersion: number | null;
  defaultCategoryKey: string;
  isLoading: boolean;
  serverSnapshotReady: boolean;
  readError: unknown;
  retryCategoryRead: () => void;
  // 카테고리 조회 헬퍼
  getCategoryLabel: (key: string) => string;
  getCategoryColor: (key: string) => string;
  getCategoryBudget: (key: string) => number | null;
  // CRUD 작업
  addCategory: (label: string, color: string, budget?: number | null) => Promise<number>;
  updateCategory: (id: string, data: { label?: string; color?: string; budget?: number | null }, expectedVersion: number) => Promise<number>;
  deleteCategory: (id: string, expectedVersion: number) => Promise<number>;
  setBudget: (id: string, budget: number | null, expectedVersion: number) => Promise<number>;
  reorderCategories: (categories: CategoryDocument[], expectedCatalogVersion: number) => Promise<number>;
  setDefaultCategory: (key: string, expectedCatalogVersion: number) => Promise<number>;
  activeCategories: CategoryDocument[];
}

const CategoryContext = createContext<CategoryContextType | undefined>(undefined);

// 알 수 없는 카테고리용 기본값
const UNKNOWN_CATEGORY = {
  label: '알 수 없음',
  color: '#6B7280',
};

const EMPTY_CATEGORIES: CategoryDocument[] = [];

export function CategoryProvider({ children }: { children: React.ReactNode }) {
  const [catalog, setCatalog] = useState<CategoryCatalogReadModel | null>(null);
  const categories = catalog?.categories ?? EMPTY_CATEGORIES;
  const [isLoading, setIsLoading] = useState(true);
  const [serverSnapshotReady, setServerSnapshotReady] = useState(false);
  const [readError, setReadError] = useState<unknown>(null);
  const [readAttempt, setReadAttempt] = useState(0);
  const {
    householdKey,
    isSessionVerified = true,
    remoteReadEpoch = 0,
  } = useHousehold();
  const householdId = householdKey ?? '';

  useLayoutEffect(() => {
    if (!householdId) {
      setCatalog(null);
      setIsLoading(false);
      setServerSnapshotReady(false);
      setReadError(null);
      return;
    }
    setCatalog(null);
    setIsLoading(true);
    setServerSnapshotReady(false);
    setReadError(null);
  }, [householdId]);

  // 초기화 및 실시간 구독
  useEffect(() => {
    setServerSnapshotReady(false);
    if (!householdId) {
      setCatalog(null);
      setIsLoading(false);
      setServerSnapshotReady(false);
      setReadError(null);
      return;
    }
    if (!isSessionVerified) return;

    let cancelled = false;
    let unsubscribe: (() => void) | undefined;

    void import('@/features/category-budget/application/categoryCatalog')
      .then(({ subscribeToCategoryCatalog }) => {
        if (cancelled) return;
        // 신규 가구의 기본 카테고리는 서버 온보딩 흐름이 별도 멱등 UoW로 생성합니다.
        unsubscribe = subscribeToCategoryCatalog(householdId, (nextCatalog) => {
          if (cancelled) return;
          setCatalog(nextCatalog);
          setIsLoading(false);
          setServerSnapshotReady(true);
          setReadError(null);
        }, (error) => {
          if (cancelled) return;
          setIsLoading(false);
          setServerSnapshotReady(false);
          setReadError(error);
        });
      })
      .catch((error) => {
        if (cancelled) return;
        setIsLoading(false);
        setServerSnapshotReady(false);
        setReadError(error);
      });

    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [householdId, isSessionVerified, remoteReadEpoch, readAttempt]);

  // 카테고리 조회 헬퍼
  const getCategoryLabel = useCallback(
    (key: string): string => {
      const category = categories.find((c) => c.key === key);
      return category?.label ?? UNKNOWN_CATEGORY.label;
    },
    [categories]
  );

  const activeCategories = useMemo(() => categories.filter(c => c.isActive), [categories]);

  const getCategoryColor = useCallback(
    (key: string): string => {
      const category = categories.find((c) => c.key === key);
      return categoryAccent(category ?? UNKNOWN_CATEGORY, activeCategories);
    },
    [categories, activeCategories]
  );

  const getCategoryBudget = useCallback(
    (key: string): number | null => {
      const category = categories.find((c) => c.key === key);
      return category?.budget ?? null;
    },
    [categories]
  );

  // CRUD 작업
  // 첫 import가 끝나기 전에 가구나 사용자가 바뀌면 새 세션으로 이전 편집을 보내지 않습니다.
  const edit = useCallback(async (
    run: (commands: typeof import('@/features/category-budget/application/categoryCommands').categoryCommands) => Promise<number>
  ) => {
    const scope = getClientSessionScope();
    if (!isSessionVerified || !scope || scope.householdId !== householdId) throw new Error('CATEGORY_SESSION_CHANGED');
    const { categoryCommands } = await import('@/features/category-budget/application/categoryCommands');
    if (getClientSessionScope() !== scope) throw new Error('CATEGORY_SESSION_CHANGED');
    return run(categoryCommands);
  }, [householdId, isSessionVerified]);

  const value: CategoryContextType = {
    categories,
    catalogVersion: catalog?.catalogVersion ?? null,
    defaultCategoryKey: catalog?.defaultCategoryId ?? '',
    isLoading,
    serverSnapshotReady: isSessionVerified && serverSnapshotReady,
    readError,
    retryCategoryRead: () => {
      if (!isSessionVerified || readError == null) return;
      setReadError(null);
      setReadAttempt(attempt => attempt + 1);
    },
    getCategoryLabel,
    getCategoryColor,
    getCategoryBudget,
    addCategory: (label, color, budget = null) => edit(commands => commands.create(householdId, {
      key: `custom_${Date.now()}`, label, color, budget, order: categories.length, isActive: true,
    })),
    updateCategory: (id, changes, version) => edit(commands => commands.update(householdId, id, changes, version)),
    deleteCategory: (id, version) => edit(commands => commands.archive(householdId, id, version)),
    setBudget: (id, budget, version) => edit(commands => commands.setBudget(householdId, id, budget, version)),
    reorderCategories: (items, version) => edit(commands => commands.reorder(householdId,
      items.map(({ id }, order) => ({ id, order })), version)),
    setDefaultCategory: (id, version) => edit(commands => commands.setDefault(householdId, id, version)),
    activeCategories,
  };

  return <CategoryContext.Provider value={value}>{children}</CategoryContext.Provider>;
}

export function useCategoryContext(): CategoryContextType {
  const context = useContext(CategoryContext);
  if (context === undefined) {
    throw new Error('useCategoryContext must be used within a CategoryProvider');
  }
  return context;
}
