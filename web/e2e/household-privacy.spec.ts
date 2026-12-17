import { expect, test } from '@playwright/test';
import {
  callEmulatorFunction, commitFixture, createEmulatorAccount, createHouseholdThroughUi,
  readExpenseDocuments, resetTestAccount,
} from './emulator';
import { documentId, openAddTransaction, openExpenseEdit, seoulDate } from './finance-helpers';

test('신규 보호 가구의 지출을 암호문으로 저장하고 가구원만 다시 읽고 수정할 수 있다', async ({ page, request }) => {
  await resetTestAccount();
  await commitFixture(request, [
    { path: 'operations/householdPrivacy', value: { version: 1, encryptNewHouseholds: true } },
  ]);
  const { householdId, idToken } = await createHouseholdThroughUi(page);
  const add = await openAddTransaction(page);
  await add.getByPlaceholder('가맹점명을 입력하세요').fill('가상 비공개 서점');
  await add.locator('input[type="number"]').fill('34721');
  await add.locator('input[type="date"]').fill(seoulDate());
  await add.getByPlaceholder('메모를 입력하세요').fill('보관할 기록');
  await add.getByRole('button', { name: '식비', exact: true }).click();
  await add.getByRole('button', { name: '추가', exact: true }).click();
  await expect.poll(() => readExpenseDocuments(request)).toHaveLength(1);
  const [stored] = await readExpenseDocuments(request);
  const id = documentId(stored);
  const path = 'households/' + householdId + '/ledgerTransactions/' + id;
  const fields = Object.fromEntries(Object.entries(stored.fields?.privateFieldsV1?.mapValue?.fields ?? {})
    .map(([key, value]) => [key, value.stringValue]));
  for (const key of ['merchant', 'amountInWon', 'memo']) {
    expect(fields[key]).toEqual(expect.any(String));
    expect(stored.fields).not.toHaveProperty(key);
  }
  expect(JSON.stringify(stored)).not.toMatch(/가상 비공개 서점|보관할 기록|"integerValue":"34721"/);
  // 저장 직후 실시간 구독도 같은 지출을 복호화합니다. 이전 문서를 닫고 새 홈의 응답만 검사합니다.
  await page.goto('about:blank');
  const opened = page.waitForResponse(response => {
    if (!response.url().endsWith('/executeHouseholdQuery') || response.request().method() !== 'POST') return false;
    const query = response.request().postDataJSON().data;
    return query.query === 'privacy.open-fields.v1'
      && query.payload.items.some((item: { path: string }) => item.path === path);
  });
  await page.goto('/');
  expect((await (await opened).json()).result.result.kind).toBe('succeeded');
  await page.getByTestId('calendar-day-' + seoulDate()).click();
  await expect(page.getByTestId('expense-item').filter({ hasText: '가상 비공개 서점' })).toContainText('34,721');

  const outsider = await createEmulatorAccount(request, 'nonmember@household.test');
  const denied = await callEmulatorFunction(request, 'executeHouseholdQuery', {
    contractVersion: 'household-query.v1', queryId: 'outside', householdId, query: 'privacy.open-fields.v1',
    payload: { items: [{ path, fields }] },
  }, outsider.idToken);
  expect(denied).toMatchObject({ result: { kind: 'rejected', error: { code: 'FORBIDDEN' } } });
  const legacy = await callEmulatorFunction(request, 'executeHouseholdCommand', {
    contractVersion: 'household-command.v1', commandId: 'old-web', idempotencyKey: 'old-web', householdId,
    command: 'ledger.update-transaction.v1', payload: { transactionId: id, expectedVersion: 1, patch: { amountInWon: 500 } },
  }, idToken);
  expect(legacy).toMatchObject({ result: { kind: 'rejected', error: { code: 'UPDATE_REQUIRED' } } });

  const edit = await openExpenseEdit(page, id);
  await expect(edit.getByPlaceholder('메모를 입력하세요')).toHaveValue('보관할 기록');
  await edit.getByPlaceholder('메모를 입력하세요').fill('수정한 기록');
  await edit.getByRole('button', { name: '저장', exact: true }).click();
  await expect.poll(async () => (await readExpenseDocuments(request))[0].fields?.aggregateVersion?.integerValue).toBe('2');
  const [updated] = await readExpenseDocuments(request);
  expect(updated.fields?.privateFieldsV1?.mapValue?.fields?.memo?.stringValue).not.toBe(fields.memo);
  expect(JSON.stringify(updated)).not.toMatch(/가상 비공개 서점|수정한 기록|"integerValue":"34721"/);
  await page.goto('/');
  await page.getByRole('button', { name: '검색', exact: true }).click();
  await page.getByPlaceholder('지출처명, 메모, 카드명, 태그 검색').fill('수정한 기록');
  await expect(page.getByText('1건 · 34,721원', { exact: true })).toBeVisible();
});
