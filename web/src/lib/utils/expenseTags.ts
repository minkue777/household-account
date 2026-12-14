import limits from '@/shared/expense-ui/limits.json';

export const MAX_EXPENSE_TAGS = limits.maxTags;
export const MAX_EXPENSE_TAG_LENGTH = limits.maxTagLength;

/** Keep tag spelling intact while accepting the # prefix used in the UI. */
export function normalizeExpenseTags(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((tag) => typeof tag !== 'string')) return [];
  return Array.from(new Set((value as string[])
    .map((tag) => tag.trim().replace(/^#+/, '').trim())
    .filter((tag) => tag !== '')));
}

// HTML maxLength는 UTF-16 길이를 세므로 서버·퀵에딧처럼 정리한 뒤 유니코드 코드 포인트를 셉니다.
export function isExpenseTagTooLong(tag: string) {
  return Array.from(tag).length > MAX_EXPENSE_TAG_LENGTH;
}

export function validateExpenseTags(
  values: string[],
  originalTags?: string[],
): { tags: string[] } | { error: string } {
  const tags = normalizeExpenseTags(values);
  if (originalTags) {
    const original = normalizeExpenseTags(originalTags);
    if (tags.length === original.length && tags.every((tag, index) => tag === original[index])) {
      return { tags };
    }
  }
  if (tags.some(isExpenseTagTooLong)) {
    return { error: `태그는 ${MAX_EXPENSE_TAG_LENGTH}자까지 입력할 수 있어요.` };
  }
  if (tags.length > MAX_EXPENSE_TAGS) {
    return { error: `태그는 최대 ${MAX_EXPENSE_TAGS}개까지 추가할 수 있어요.` };
  }
  return { tags };
}
