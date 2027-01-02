import { expect, test } from '@playwright/test';
import { resetTestAccount } from './emulator';
import { createFinanceHousehold, documentId, findExpense, openAddTransaction, openExpenseEdit, seoulDate, waitForExpense } from './finance-helpers';

test.beforeEach(async () => { await resetTestAccount(); });

test('[T-LED-011][LED-011][T-SEA-004][SEA-006] 여행 태그를 저장·재사용하고 태그 검색 합계와 삭제가 새로고침 후에도 일치한다', async ({ page, request }, testInfo) => {
  await createFinanceHousehold(page, request);
  await page.setViewportSize({ width: 390, height: 844 });
  let dialog = await openAddTransaction(page);
  await dialog.getByPlaceholder('가맹점명을 입력하세요').fill('부산 숙소');
  await dialog.locator('input[type="number"]').fill('120000');
  await dialog.locator('input[type="date"]').fill(seoulDate());
  await dialog.getByPlaceholder('메모를 입력하세요').fill('2박 숙박');
  await dialog.getByLabel('태그', { exact: true }).fill('2026부산여행');
  await dialog.getByRole('button', { name: '태그 추가', exact: true }).click();
  await page.screenshot({ path: testInfo.outputPath('tags-mobile-add.png'), fullPage: true });
  await dialog.getByRole('button', { name: '추가', exact: true }).click();
  const first = await waitForExpense(request, '부산 숙소');
  expect(first.fields?.tags?.arrayValue?.values).toEqual([{ stringValue: '2026부산여행' }]);

  dialog = await openAddTransaction(page);
  await dialog.getByPlaceholder('가맹점명을 입력하세요').fill('부산 식당');
  await dialog.getByPlaceholder('메모를 입력하세요').fill('저녁 식사');
  await dialog.locator('input[type="number"]').fill('28000');
  await dialog.locator('input[type="date"]').fill(seoulDate());
  await dialog.getByRole('button', { name: '#2026부산여행', exact: true }).click();
  await dialog.getByRole('button', { name: '추가', exact: true }).click();
  const second = await waitForExpense(request, '부산 식당');
  expect(second.fields?.tags?.arrayValue?.values).toEqual([{ stringValue: '2026부산여행' }]);

  dialog = await openExpenseEdit(page, documentId(first));
  await expect(dialog.getByRole('button', { name: '2026부산여행 태그 제거' })).toBeVisible();
  await dialog.getByRole('button', { name: '닫기', exact: true }).click();
  await page.screenshot({ path: testInfo.outputPath('tags-mobile-list.png'), fullPage: true });
  await page.getByRole('button', { name: '2026부산여행 태그 검색' }).first().click();
  const search = page.getByPlaceholder('지출처명, 메모, 카드명, 태그 검색');
  await expect(search).toHaveValue('#2026부산여행');
  await expect(page.getByText('2건 · 148,000원', { exact: true })).toBeVisible();
  await expect(page.getByRole('dialog', { name: '지출 수정' })).toHaveCount(0);
  await search.fill('#2026');
  await expect(page.getByText('2건 · 148,000원', { exact: true })).toBeVisible();
  await search.fill('#부산');
  await expect(page.getByText('2건 · 148,000원', { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('tags-mobile-search.png'), fullPage: true });

  dialog = await openExpenseEdit(page, documentId(second));
  await dialog.getByRole('button', { name: '2026부산여행 태그 제거' }).click();
  await dialog.getByRole('button', { name: '저장', exact: true }).click();
  await expect.poll(async () => (await findExpense(request, documentId(second)))?.fields?.tags?.arrayValue?.values ?? []).toEqual([]);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('/');
  await page.getByRole('button', { name: '검색', exact: true }).click();
  await search.fill('#2026부산여행');
  await expect(page.getByText('1건 · 120,000원', { exact: true })).toBeVisible();
  await search.fill('#2026');
  await expect(page.getByText('1건 · 120,000원', { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('tags-desktop-search.png'), fullPage: true });
  await search.fill('부산여행');
  await expect(page.getByText('1건 · 120,000원', { exact: true })).toBeVisible();
});

test('[T-SEA-004][SEA-006] 지출 저장 직후 태그를 눌러도 첫 합계부터 전체 내역을 표시한다', async ({ page, request }) => {
  await createFinanceHousehold(page, request);
  await page.setViewportSize({ width: 390, height: 844 });
  const add = async (merchant: string, amount: number) => {
    const dialog = await openAddTransaction(page);
    await dialog.getByPlaceholder('가맹점명을 입력하세요').fill(merchant);
    await dialog.locator('input[type="number"]').fill(String(amount));
    await dialog.getByLabel('태그', { exact: true }).fill('2027 전주');
    await dialog.getByRole('button', { name: '태그 추가', exact: true }).click();
    await dialog.getByRole('button', { name: '추가', exact: true }).click();
  };
  await add('전주 숙소', 12000);
  await waitForExpense(request, '전주 숙소');

  // 두 요청의 순서만 제어하고 저장과 조회는 모두 에뮬레이터에서 실행합니다.
  const save = Promise.withResolvers<void>();
  const search = Promise.withResolvers<void>();
  const command = 'ledger.record-manual-transaction.v1';
  await page.route('**/executeHouseholdCommand', async route => {
    if (route.request().postDataJSON()?.data?.command === command) await save.promise;
    await route.continue();
  });
  let searching = false;
  await page.route('**/documents/households/*:runQuery*', async route => {
    const query = route.request().postDataJSON()?.structuredQuery;
    if (query?.from?.[0]?.collectionId === 'ledgerTransactions' && !JSON.stringify(query.where ?? {}).includes('accountingDate')) {
      searching = true;
      await search.promise;
    }
    await route.continue();
  });
  const dialog = page.getByRole('dialog', { name: '지출 검색', exact: true });
  const spinner = dialog.getByRole('status', { name: '검색 중' });
  try {
    await add('전주 식당', 8000);
    const tags = page.getByRole('button', { name: '2027 전주 태그 검색' });
    await expect(tags).toHaveCount(2);
    await tags.first().click();
    await expect.poll(() => searching).toBe(true);
    await expect(spinner).toBeVisible();
    // 최종 합계가 맞아도 중간에 잘못 표시된 합계를 놓치지 않도록 처음 한 번만 기록합니다.
    const firstTotal = await dialog.evaluateHandle(root => {
      const first = { text: '' };
      const observer = new MutationObserver(() => {
        const text = root.querySelector('[role="status"]')?.textContent;
        if (!text?.includes('건 ·')) return;
        first.text = text;
        observer.disconnect();
      });
      observer.observe(root, { childList: true, subtree: true, characterData: true });
      return first;
    });
    const saved = page.waitForResponse(response => response.url().endsWith('/executeHouseholdCommand')
      && response.request().postDataJSON()?.data?.command === command);
    save.resolve();
    const response = await saved;
    expect(response.ok()).toBe(true);
    await response.finished();
    await waitForExpense(request, '전주 식당');
    const total = '2건 · 20,000원';
    search.resolve();
    await expect(dialog.getByText(total, { exact: true })).toBeVisible();
    expect((await firstTotal.jsonValue()).text).toContain(total);
    await expect(dialog.getByText('전주 숙소')).toBeVisible();
    await expect(dialog.getByText('전주 식당')).toBeVisible();
  } finally {
    save.resolve();
    search.resolve();
    await page.unrouteAll({ behavior: 'wait' });
  }
});
