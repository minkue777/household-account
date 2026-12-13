import { expect, test } from '@playwright/test';
import { createHouseholdThroughUi, readExpenseDocuments, resetTestAccount } from './emulator';
import { openAddTransaction } from './finance-helpers';

test('[T-PWA-006][PWA-008] 종료된 명령은 기록 없이 거절하고 새 입력을 덮지 않은 채 초안을 다시 연다', async ({ page, request }) => {
  await resetTestAccount();
  await createHouseholdThroughUi(page);
  const dialog = await openAddTransaction(page);
  let attempts = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/executeHouseholdCommand', async route => {
    const req = route.request();
    if (req.method() !== 'POST' || req.postDataJSON()?.data?.command !== 'ledger.record-manual-transaction.v1') {
      await route.continue();
      return;
    }
    attempts++;
    const body = req.postDataJSON();
    body.data.contractVersion = 'household-command.v0';
    // 버전만 바꿔 실제 에뮬레이터에 보내고 두 번째 입력을 시작한 뒤 응답을 전달합니다.
    const response = await route.fetch({ postData: body });
    expect((await response.json()).result).toMatchObject({
      commandId: body.data.commandId, contractVersion: 'household-command-response.v1',
      result: { kind: 'rejected', error: { code: 'UPDATE_REQUIRED', retryable: false } },
    });
    await gate;
    await route.fulfill({ response });
  });
  const merchant = dialog.getByPlaceholder('가맹점명을 입력하세요');
  const amount = dialog.locator('input[type="number"]');
  const memo = dialog.getByPlaceholder('메모를 입력하세요');
  try {
    await merchant.fill('거절된 초안');
    await amount.fill('12345');
    await memo.fill('기존 메모');
    await dialog.getByRole('button', { name: '추가', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await page.getByRole('button', { name: '지출 추가', exact: true }).click();
    await merchant.fill('새로 작성한 지출');
  } finally {
    release();
  }
  await expect(page.getByText('앱 갱신 필요', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '확인', exact: true }).click();
  await expect(merchant).toHaveValue('새로 작성한 지출');
  await dialog.getByRole('button', { name: '취소', exact: true }).click();
  await page.getByRole('button', { name: '작성하던 입력 다시 열기' }).click();
  await expect(merchant).toHaveValue('거절된 초안');
  await expect(amount).toHaveValue('12345');
  await expect(memo).toHaveValue('기존 메모');
  expect(attempts).toBe(1);
  expect(await readExpenseDocuments(request)).toEqual([]);
});
