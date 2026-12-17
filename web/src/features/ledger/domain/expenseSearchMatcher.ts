import type { Expense } from '@/types/expense';

const CARD_LABEL_ALIAS_GROUPS = [
  ['국민', '국민카드', 'KB', 'KB국민', 'KB국민카드'],
  ['삼성', '삼성카드'],
  ['농협', '농협카드', 'NH', 'NH농협'],
  ['롯데', '롯데카드'],
  ['비씨', '비씨카드', 'BC', 'BC카드'],
  ['현대', '현대카드'],
  ['우리', '우리카드'],
  ['신한', '신한카드'],
  ['하나', '하나카드'],
  ['IBK기업카드', 'IBK', '기업카드', 'IBK기업은행', '기업은행'],
  ['네이버페이', '네이버'],
  ['카카오페이', '카카오'],
  ['토스', '토스뱅크'],
  ['대전사랑카드', '대전사랑', '대전지역화폐'],
  ['경기지역화폐', '경기지역', '경기화폐'],
  ['세종지역화폐', '여민전', '세종화폐'],
  ['온누리상품권', '온누리'],
] as const;

// 같은 카드사의 별칭은 모두 같은 배열을 가리킵니다. 중복된 별칭은 먼저 등록된 그룹을 사용합니다.
const CARD_LABEL_ALIASES = new Map<string, readonly string[]>();
for (const group of CARD_LABEL_ALIAS_GROUPS) {
  for (const alias of group) {
    const key = compactSearchText(alias);
    if (!CARD_LABEL_ALIASES.has(key)) CARD_LABEL_ALIASES.set(key, group);
  }
}

const CARD_TYPE_SEARCH_TERMS: Record<string, string[]> = {
  main: ['main', '본인', '본인카드'],
  family: ['family', '가족', '가족카드'],
  manual: ['manual', '수동'],
  local_currency: ['local_currency', '지역', '지역화폐'],
};

const EXACT_CARD_KEYWORD_PATTERN = /^(.+?)\s*\(\s*([0-9*xX＊]{4})\s*\)$/;

function normalizeSearchText(value: string | undefined): string {
  return (value || '').trim().toLowerCase();
}

function compactSearchText(value: string | undefined): string {
  return normalizeSearchText(value).replace(/\s+/g, '');
}

function parseExactCardSearchKeyword(keyword: string) {
  const match = keyword.trim().match(EXACT_CARD_KEYWORD_PATTERN);
  if (!match) return null;
  const aliases = CARD_LABEL_ALIASES.get(compactSearchText(match[1]));
  return aliases ? { aliases, token: normalizeCardToken(match[2]) } : null;
}

function extractCardLabel(cardValue: string | undefined): string {
  const value = cardValue?.trim() || '';
  if (!value) {
    return '';
  }

  const match = value.match(/^(.+?)\s*\(/);
  if (match) {
    return match[1].trim();
  }

  return /^[0-9*xX＊]{4}$/.test(value) ? '' : value;
}

function normalizeCardToken(cardValue: string | undefined): string {
  const value = cardValue?.trim() || '';
  const token = value.match(/\(([0-9*xX＊]{4})\)/)?.[1] || value;

  return token
    .toLowerCase()
    .replace(/＊/g, 'x')
    .replace(/\*/g, 'x')
    .replace(/[^0-9x]/g, '')
    .slice(-4);
}

function matchesCardToken(leftToken: string, rightToken: string): boolean {
  if (!leftToken || !rightToken || leftToken.length !== rightToken.length) {
    return false;
  }

  return leftToken
    .split('')
    .every((char, index) => char === rightToken[index] || char === 'x' || rightToken[index] === 'x');
}

function getExpenseCardSearchTexts(cardValue: string, cardType: string): string[] {
  const cardLabel = extractCardLabel(cardValue);
  const cardToken = normalizeCardToken(cardValue);
  const searchTexts = [cardValue, cardType, ...(CARD_TYPE_SEARCH_TERMS[cardType] || [])];

  if (cardLabel) {
    const aliases = CARD_LABEL_ALIASES.get(compactSearchText(cardLabel)) ?? [cardLabel];
    searchTexts.push(...aliases);
    if (cardToken) searchTexts.push(...aliases.map(alias => `${alias}(${cardToken})`));
  }

  if (cardToken) {
    searchTexts.push(cardToken, `(${cardToken})`);
  }

  return searchTexts;
}

export function createExpenseSearchMatcher(keyword: string): (expense: Expense) => boolean {
  const normalizedKeyword = normalizeSearchText(keyword);
  if (!normalizedKeyword) return () => false;
  if (normalizedKeyword.startsWith('#')) {
    const tagKeyword = normalizedKeyword.replace(/^#+/, '').trim();
    return expense => Boolean(tagKeyword) && (expense.tags ?? []).some(tag => normalizeSearchText(tag).includes(tagKeyword));
  }
  const exactCardKeyword = parseExactCardSearchKeyword(keyword);
  const compactKeyword = normalizedKeyword.replace(/\s+/g, '');
  // 같은 검색어에서 반복되는 카드 판정만 공유하고, 거래의 현재 필드는 매번 읽는다.
  const cardMatches = new Map<string, boolean>();
  const matchesCard = (expense: Expense) => {
    const cardValue = expense.cardEvidence || expense.cardLastFour || '';
    const cardType = expense.cardType || '';
    const key = JSON.stringify([cardValue, cardType]);
    const known = cardMatches.get(key);
    if (known !== undefined) return known;

    const matches = exactCardKeyword
      ? CARD_LABEL_ALIASES.get(compactSearchText(extractCardLabel(cardValue))) === exactCardKeyword.aliases
        && matchesCardToken(normalizeCardToken(cardValue), exactCardKeyword.token)
      : getExpenseCardSearchTexts(cardValue, cardType).some(value => compactSearchText(value).includes(compactKeyword));
    cardMatches.set(key, matches);
    return matches;
  };
  return expense => normalizeSearchText(expense.merchant).includes(normalizedKeyword)
    || normalizeSearchText(expense.memo).includes(normalizedKeyword)
    || (expense.tags ?? []).some(tag => normalizeSearchText(tag).includes(normalizedKeyword))
    || matchesCard(expense);
}

export function expenseMatchesSearch(expense: Expense, keyword: string): boolean {
  return createExpenseSearchMatcher(keyword)(expense);
}
