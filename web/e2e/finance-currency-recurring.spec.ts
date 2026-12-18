import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { commitFixture, readFirestoreCollection, resetTestAccount, writeFirestoreFixture } from './emulator';
import { addCategoryThroughUi, addExpenseThroughUi, createFinanceHousehold, documentId, openCategorySettings, textField } from './finance-helpers';
import { readFileSync } from 'node:fs';
test.beforeEach(async () => { await resetTestAccount(); });

test('[BAL-003][BAL-004][LED-010][HOME-002] 구형 잔액 카드는 기본값으로 표시하고 지역화폐 지출은 카테고리에서 바로 편집한다', async ({ page, request }) => {
  const householdId = await createFinanceHousehold(page, request);
  const gyeonggi = await addExpenseThroughUi(page, request, { merchant: '경기 결제', amount: 3000, category: '식비' });
  const daejeon = await addExpenseThroughUi(page, request, { merchant: '대전 결제', amount: 5000, category: '식비' });
  await addExpenseThroughUi(page, request, { merchant: '유형 없는 결제', amount: 7000, category: '생활비' });
  for (const [document, type] of [[gyeonggi, 'gyeonggi'], [daejeon, 'daejeon']] as const) {
    await writeFirestoreFixture(request, `households/${householdId}/ledgerTransactions/${documentId(document)}`, { ...document.fields!, localCurrencyType: { stringValue: type } });
  }
  await writeFirestoreFixture(request, `households/${householdId}/homePreferences/home`, {
    left: { stringValue: 'MONTHLY_EXPENSE' }, right: { stringValue: 'LOCAL_CURRENCY_BALANCE' }, aggregateVersion: { integerValue: '1' },
  });
  await writeFirestoreFixture(request, `households/${householdId}/localCurrencyBalances/gyeonggi`, {
    localCurrencyType: { stringValue: 'gyeonggi' }, balanceInWon: { integerValue: '25000' },
  });
  const manifest = JSON.parse(readFileSync('.next/react-loadable-manifest.json', 'utf8')) as Record<string, { files: string[] }>;
  const daily = Object.entries(manifest).find(([key]) =>
    key.replaceAll('\\', '/').endsWith('LedgerPage.tsx -> @/components/expense/ExpenseDetail'))?.[1];
  const files = daily?.files.filter(file => file.endsWith('.js') && file.includes('home-expense-detail.')) ?? [];
  expect(files.length).toBeGreaterThan(0);
  let held = false;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.setViewportSize({ width: 390, height: 640 });
  await page.route(url => files.some(file => url.pathname.endsWith('/' + file)), async route => {
    held = true;
    await pending;
    await route.continue();
  }, { times: 1 });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const cards = page.locator('.balance-card-glass');
  await expect(cards.first()).toContainText('월 지출');
  await expect(cards.first()).toContainText('15,000원');
  await expect(cards.nth(1)).toContainText('월 잔여 예산');
  await expect(page.getByText('지역화폐 잔액')).toHaveCount(0);
  const food = page.locator('.ledger-category-card').getByRole('button', { name: /식비/ });
  await food.evaluate(button => button.scrollIntoView({ block: 'center' }));
  const scrollY = await page.evaluate(() => window.scrollY);
  expect(scrollY).toBeGreaterThan(0);
  // 고정 배경은 화면을 잠갔다 풀 때마다 홈 상단까지 다시 합성한다.
  const body = page.locator('body');
  await expect(body).toHaveCSS('background-attachment', 'scroll');
  const mascot = page.getByRole('img', { name: '자산으로 이동' });
  const position = await mascot.boundingBox();
  expect(position).not.toBeNull();
  await food.click();
  const detail = page.getByRole('dialog', { name: '식비', exact: true });
  await expect(detail).toBeVisible();
  await expect(detail.getByRole('button', { name: '닫기' })).toBeFocused();
  await expect(body).toHaveCSS('background-attachment', 'scroll');
  await expect(body).toHaveCSS('overflow', 'hidden');
  expect(await mascot.boundingBox()).toEqual(position);
  await expect(detail.getByText('경기 결제', { exact: true })).toBeVisible();
  await expect(detail.getByText('대전 결제', { exact: true })).toBeVisible();
  await expect(detail.getByText('유형 없는 결제', { exact: true })).toHaveCount(0);
  // 날짜별 코드 도착 전후 모두 목록 또는 수정창이 보여야 합니다.
  const frames = await page.evaluateHandle(y => {
    const state = { exposed: false, moved: false, done: false };
    const inspect = () => {
      if (state.done) return;
      const dialogs = document.querySelectorAll<HTMLElement>('[role="dialog"][aria-label="식비"], [role="dialog"][aria-label="지출 수정"]');
      if (!Array.from(dialogs).some(el => el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }))) state.exposed = true;
      if (window.scrollY !== y) state.moved = true;
      requestAnimationFrame(inspect);
    };
    inspect();
    return state;
  }, scrollY);
  try {
    await detail.getByText('경기 결제', { exact: true }).click();
    await expect.poll(() => held).toBe(true);
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    expect(await frames.evaluate(state => state.exposed)).toBe(false);
  } finally {
    release();
  }
  const editor = page.getByRole('dialog', { name: '지출 수정' });
  await expect(editor.getByLabel('가맹점명')).toHaveValue('경기 결제');
  await expect(detail).toHaveCount(0);
  expect(await frames.evaluate(state => { state.done = true; return state; })).toMatchObject({ exposed: false, moved: false });
  await editor.getByRole('button', { name: '닫기', exact: true }).click();
  await expect(editor).toHaveCount(0);
  expect(await page.evaluate(() => window.scrollY)).toBe(scrollY);
});

test('[REC-001][REC-006] 정기지출 생성·수정·비활성·재활성·삭제는 실제 서버에 저장되고 최초 등록자를 유지한다', async ({ page, request }) => {
  await checkRecurringPlan(page, request, false);
});

test('[REC-001][REC-006] 보호 가구의 암호화된 정기지출을 실시간 구독과 새로고침 후에도 읽고 변경한다', async ({ page, request }) => {
  await commitFixture(request, [
    { path: 'operations/householdPrivacy', value: { version: 1, encryptNewHouseholds: true } },
  ]);
  await checkRecurringPlan(page, request, true);
});

async function checkRecurringPlan(page: Page, request: APIRequestContext, encrypted: boolean) {
  await page.setViewportSize({ width: 393, height: 852 });
  const householdId = await createFinanceHousehold(page, request);
  await page.goto('/settings');
  await page.getByRole('button', { name: /^정기 지출\s*0개$/ }).click();
  await page.getByRole('button', { name: '새 정기 지출 추가', exact: true }).click();
  await page.getByPlaceholder('예: 삼성생명').fill('정기 보험료');
  await page.getByPlaceholder('50000').fill('51000');
  await page.getByPlaceholder('15').fill('31');
  await page.getByRole('button', { name: '고정비', exact: true }).click();
  await expect(page.getByRole('button', { name: '고정비', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.getByPlaceholder('예: 보험료').fill('자동납부하는정기보험료의긴메모가있어도수정삭제버튼은가려지지않아야합니다');
  await page.getByRole('button', { name: '추가', exact: true }).click();
  await expect(page.getByText('매월 31일 · 51,000원', { exact: true })).toBeVisible();
  await expect(page.getByRole('img', { name: '고정비', exact: true })).toHaveText('고정');
  const plans = await readFirestoreCollection(request, `households/${householdId}/recurringPlans`);
  expect(plans).toHaveLength(1);
  const planId = documentId(plans[0]);
  if (encrypted) {
    const [stored] = await readFirestoreCollection(request, 'recurring_expenses');
    expect(documentId(stored)).toBe(planId);
    for (const key of ['merchant', 'amount', 'category', 'memo']) {
      expect(stored.fields?.privateFieldsV1?.mapValue?.fields?.[key]?.stringValue).toEqual(expect.any(String));
      expect(stored.fields).not.toHaveProperty(key);
    }
  }
  const creator = textField(plans[0], 'creatorMemberId');
  expect(creator).toBeTruthy();
  await page.getByRole('button', { name: /^정기 지출\s*1개$/ }).evaluate(element => element.scrollIntoView({ block: 'start' }));
  await expect(page.getByRole('button', { name: '정기 보험료 정기 지출 수정' })).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole('button', { name: '정기 보험료 정기 지출 삭제' })).toBeInViewport({ ratio: 1 });
  await expect(page.getByTitle('비활성화', { exact: true })).toBeInViewport({ ratio: 1 });
  await page.getByRole('button', { name: '정기 보험료 정기 지출 수정' }).click();
  await page.getByPlaceholder('50000').fill('62000');
  await page.getByPlaceholder('15').fill('15');
  await page.getByRole('button', { name: '저장', exact: true }).click();
  await expect(page.getByText('매월 15일 · 62,000원', { exact: true })).toBeVisible();
  await page.getByTitle('비활성화', { exact: true }).click();
  await expect(page.getByText('비활성', { exact: true })).toBeVisible();
  await page.getByTitle('활성화', { exact: true }).click();
  await expect(page.getByText('비활성', { exact: true })).toHaveCount(0);
  const updated = (await readFirestoreCollection(request, `households/${householdId}/recurringPlans`)).find(doc => documentId(doc) === planId)!;
  expect(textField(updated, 'creatorMemberId')).toBe(creator);
  await page.reload();
  await page.getByRole('button', { name: /^정기 지출\s*1개$/ }).click();
  await expect(page.getByText('매월 15일 · 62,000원', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '정기 보험료 정기 지출 삭제' }).click();
  await page.getByRole('dialog', { name: '정기 지출 삭제' }).getByRole('button', { name: '삭제', exact: true }).click();
  await expect(page.getByText('등록된 정기 지출이 없습니다.', { exact: true })).toBeVisible();
  await expect.poll(async () => (await readFirestoreCollection(request, 'recurring_expenses')).length).toBe(0);
}

test('[REC-005][CAT-002][CAT-003] 카테고리 보관은 비활성 정기지출 참조도 기본 카테고리로 변경한다', async ({ page, request }) => {
  await createFinanceHousehold(page, request);
  const custom = await addCategoryThroughUi(page, request, '문화비');
  await page.goto('/settings');
  await page.getByRole('button', { name: /^정기 지출\s*0개$/ }).click();
  await page.getByRole('button', { name: '새 정기 지출 추가', exact: true }).click();
  await page.getByPlaceholder('예: 삼성생명').fill('문화 구독료');
  await page.getByPlaceholder('50000').fill('5500');
  await page.getByPlaceholder('15').fill('15');
  await page.getByRole('button', { name: '문화비', exact: true }).click();
  await page.getByRole('button', { name: '추가', exact: true }).click();
  await page.getByTitle('비활성화', { exact: true }).click();
  await expect(page.getByText('비활성', { exact: true })).toBeVisible();
  const existing = (await readFirestoreCollection(request, 'recurring_expenses'))[0];
  expect(textField(existing, 'category')).toBe(textField(custom, 'categoryId'));
  await openCategorySettings(page);
  await page.getByRole('button', { name: '문화비 삭제' }).click();
  await page.getByRole('dialog', { name: '카테고리 삭제' }).getByRole('button', { name: '삭제', exact: true }).click();
  await expect.poll(async () => (await readFirestoreCollection(request, 'recurring_expenses'))[0]?.fields).toMatchObject({ category: { stringValue: 'etc' }, isActive: { booleanValue: false } });
  await page.reload();
  await page.getByRole('button', { name: /^정기 지출\s*1개$/ }).click();
  await expect(page.getByText('문화 구독료', { exact: true })).toBeVisible();
  await expect(page.getByText('비활성', { exact: true })).toBeVisible();
});
