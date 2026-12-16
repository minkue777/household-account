import { normalizeExpenseTags } from '@/lib/utils/expenseTags';
import { parseNonNegativeInteger } from '@/lib/utils/decimalInput';

type CategoryKey = string;

interface MinimalCategory {
  key: string;
  isDefault?: boolean;
}

interface BuildExpenseUpdatesParams {
  original: {
    merchant: string;
    amount: number;
    category: CategoryKey;
    memo?: string;
    date?: string;
    tags?: string[];
  };
  draft: {
    merchant: string;
    amountInput: string;
    category: CategoryKey;
    memo: string;
    date?: string;
    tags?: string[];
  };
}

export interface ExpenseUpdates {
  amount?: number;
  memo?: string;
  category?: string;
  merchant?: string;
  date?: string;
  tags?: string[];
}

export function trimExpenseMerchant(merchant: string): string {
  return merchant.trim();
}

export function parsePositiveExpenseAmount(amountInput: string): number | null {
  const parsed = parseNonNegativeInteger(amountInput);
  return parsed !== null && parsed > 0 ? parsed : null;
}

export function isExpenseSubmitEnabled(merchant: string, amountInput: string): boolean {
  return Boolean(trimExpenseMerchant(merchant)) && parsePositiveExpenseAmount(amountInput) !== null;
}

export function toOptionalMemo(memo: string): string | undefined {
  const trimmed = memo.trim();
  return trimmed ? trimmed : undefined;
}

export function resolveDefaultCategoryKey(
  categories: MinimalCategory[],
  fallbackCategory: string = 'etc'
): string {
  if (categories.length === 0) {
    return fallbackCategory;
  }
  return (categories.find(category => category.isDefault) ?? categories[0]).key;
}

export function buildExpenseUpdates({
  original,
  draft,
}: BuildExpenseUpdatesParams): ExpenseUpdates | null {
  const trimmedMerchant = trimExpenseMerchant(draft.merchant);
  const amount = parsePositiveExpenseAmount(draft.amountInput);

  if (!trimmedMerchant || amount === null) {
    return null;
  }

  const updates: ExpenseUpdates = {};

  if (trimmedMerchant !== original.merchant) {
    updates.merchant = trimmedMerchant;
  }

  if (amount !== original.amount) {
    updates.amount = amount;
  }

  if (draft.memo !== (original.memo || '')) {
    updates.memo = draft.memo;
  }

  if (draft.category !== original.category) {
    updates.category = draft.category;
  }

  if (draft.date !== undefined && draft.date !== original.date) {
    updates.date = draft.date;
  }

  if (draft.tags !== undefined) {
    const originalTags = normalizeExpenseTags(original.tags);
    const nextTags = normalizeExpenseTags(draft.tags);
    if (originalTags.length !== nextTags.length || nextTags.some((tag, index) => tag !== originalTags[index])) {
      updates.tags = nextTags;
    }
  }

  return updates;
}
