import { test, expect } from '@playwright/test';
import { createHouseholdThroughUi, resetTestAccount } from './emulator';
import { addExpenseThroughUi, documentId, expectInsideViewport, findExpense, openExpenseEdit } from './finance-helpers';

test.beforeEach(resetTestAccount);

test('[LED-001][LED-004] 모바일의 긴 가맹점명은 원장·편집 화면을 가로로 밀지 않고 저장 버튼을 누를 수 있다', async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await createHouseholdThroughUi(page);
  const merchant = '긴가맹점이름'.repeat(16);
  const row = await addExpenseThroughUi(page, request, { merchant, amount: 12000 });
  const dialog = await openExpenseEdit(page, documentId(row));
  await expect(dialog.locator('input[type="text"]').first()).toHaveValue(merchant);
  const amount = dialog.getByRole('spinbutton');
  const grouped = dialog.getByText('12,000', { exact: true });
  await expect(grouped).toBeVisible();
  await amount.click();
  await expect(grouped).toBeHidden();
  await expect(amount).toHaveValue('12000');
  await amount.blur();
  await expect(grouped).toBeVisible();

  await page.setViewportSize({ width: 320, height: 640 });
  await amount.fill('1252032000');
  await amount.blur();
  const largeAmount = dialog.getByText('1,252,032,000', { exact: true });
  const split = dialog.getByTitle('월별 분할');
  await expect(split).toContainText('월별 분할');
  await expectInsideViewport(split);
  await expect(largeAmount).toBeInViewport({ ratio: 1 });
  expect(await largeAmount.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  const valueBox = (await largeAmount.boundingBox())!;
  const splitBox = (await split.boundingBox())!;
  expect(valueBox.x + valueBox.width <= splitBox.x || valueBox.y + valueBox.height <= splitBox.y).toBe(true);
  await split.click();
  const preview = dialog.getByText('월 626,016,000원', { exact: true });
  await expect(dialog.getByRole('status')).toBeVisible();
  await expect(dialog.getByRole('status')).toHaveText('변경 내용을 먼저 저장한 뒤 월별 분할을 다시 선택해 주세요.');
  await expect(preview).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: '분할 적용', exact: true })).toHaveCount(0);
  await dialog.getByRole('button', { name: '저장', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(async () => (await findExpense(request, documentId(row)))?.fields?.amount?.integerValue).toBe('1252032000');

  await openExpenseEdit(page, documentId(row));
  await expect(largeAmount).toBeVisible();
  await split.click();
  await expect(preview).toBeVisible();
  const months = dialog.getByLabel('분할 개월 수', { exact: true });
  await months.focus();
  await expectInsideViewport(months);
  await expectInsideViewport(preview);
  const periodBox = (await months.boundingBox())!;
  const previewBox = (await preview.boundingBox())!;
  expect(periodBox.x + periodBox.width <= previewBox.x || periodBox.y + periodBox.height <= previewBox.y).toBe(true);
  await expect(dialog.getByRole('button', { name: '분할 적용', exact: true })).toBeEnabled();
  await split.click();
  await expect(preview).toBeHidden();
  await amount.fill('12000');
  await amount.blur();
  await expect(grouped).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await expectInsideViewport(dialog);
  for (const name of ['분리', '알림 보내기', '삭제', '저장']) {
    const button = dialog.getByRole('button', { name, exact: true });
    await expectInsideViewport(button);
    await expect(button).toHaveCSS('width', '151px');
    await expect(button).toHaveCSS('height', '44px');
    await expect(button).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await dialog.getByPlaceholder('메모를 입력하세요').fill('길어도 저장 가능');
  await dialog.getByRole('button', { name: '저장', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(async () => (await findExpense(request, documentId(row)))?.fields).toMatchObject({
    amount: { integerValue: '12000' }, memo: { stringValue: '길어도 저장 가능' },
  });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});
