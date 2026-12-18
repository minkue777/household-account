import { expect, test } from '@playwright/test';
import { executeHouseholdCommand, readExpenseDocuments, readFirestoreCollection, resetTestAccount, signInTestAccount } from './emulator';
import { addExpenseThroughUi, createFinanceHousehold, documentId, findExpense, integerField, openAddTransaction, openExpenseEdit, seoulDate, textField } from './finance-helpers';

test.beforeEach(async () => { await resetTestAccount(); });

test('[SPL-001][LED-008][LED-009][T-LED-012][LED-012] 항목 분할은 합계·태그를 보존하고 다른 카테고리 파생 항목을 만든 뒤 같은 원본 ID로 되돌린다', async ({ page, request }) => {
  await createFinanceHousehold(page, request);
  const original = await addExpenseThroughUi(page, request, { merchant: '분할 장보기', amount: 10001, memo: '원본 메모', category: '생활비', tags: ['2026부산여행', '가족'] });
  const expectedTags = [{ stringValue: '2026부산여행' }, { stringValue: '가족' }];
  expect(original.fields?.tags?.arrayValue?.values).toEqual(expectedTags);
  const sourceId = documentId(original);
  await (await openExpenseEdit(page, sourceId)).getByRole('button', { name: '분리', exact: true }).click();
  const split = page.getByRole('dialog', { name: '지출 내역 분리', exact: true });
  const firstItem = split.getByRole('group', { name: '항목 1', exact: true });
  const secondItem = split.getByRole('group', { name: '항목 2', exact: true });
  for (const item of [firstItem, secondItem]) {
    const amount = (await item.getByRole('textbox', { name: /금액$/ }).boundingBox())!;
    const categories = (await item.getByRole('group', { name: '카테고리', exact: true }).boundingBox())!;
    const memo = (await item.getByLabel('메모').boundingBox())!;
    expect(amount.y + amount.height).toBeLessThanOrEqual(categories.y);
    expect(categories.y + categories.height).toBeLessThanOrEqual(memo.y);
  }
  await firstItem.getByLabel('가맹점명').fill('분할 식품');
  await firstItem.getByLabel('항목 1 금액').fill('4000');
  await firstItem.getByRole('button', { name: '식비', exact: true }).click();
  await firstItem.getByLabel('메모').fill('과일');
  await secondItem.getByLabel('가맹점명').fill('분할 생활');
  await secondItem.getByLabel('메모').fill('주방세제');
  await expect(secondItem.getByLabel('항목 2 금액')).toHaveValue('6001');
  await expect(firstItem.getByRole('heading', { name: '항목 1' })).toBeVisible();
  await expect(firstItem.getByText('4,000원', { exact: true })).toBeVisible();
  await expect(secondItem.getByRole('heading', { name: '항목 2' })).toBeVisible();
  await expect(secondItem.getByText('6,001원', { exact: true })).toBeVisible();
  await split.getByRole('button', { name: '나누기', exact: true }).click();
  let children: Awaited<ReturnType<typeof readExpenseDocuments>> = [];
  await expect.poll(async () => {
    children = (await readExpenseDocuments(request)).filter(doc => textField(doc, 'derivedFromTransactionId') === sourceId && textField(doc, 'lifecycleState') === 'active');
    return children.length;
  }).toBe(2);
  expect(children.map(doc => integerField(doc, 'amount')).sort((a, b) => a - b)).toEqual([4000, 6001]);
  expect(children.map(doc => textField(doc, 'category')).sort()).toEqual(['food', 'living']);
  expect(Object.fromEntries(children.map(doc => [textField(doc, 'category'), textField(doc, 'memo')]))).toEqual({ food: '과일', living: '주방세제' });
  expect(textField((await findExpense(request, sourceId))!, 'lifecycleState')).toBe('superseded');
  for (const child of children) {
    expect(child.fields?.tags?.arrayValue?.values).toEqual(expectedTags);
    expect(textField(child, 'creatorMemberId')).toBe(textField(original, 'creatorMemberId'));
    expect(textField(child, 'source')).toBe(textField(original, 'source'));
  }
  await (await openExpenseEdit(page, documentId(children[0]))).getByRole('button', { name: '항목 분할 되돌리기' }).click();
  await expect.poll(async () => (await readExpenseDocuments(request)).filter(doc => textField(doc, 'lifecycleState') === 'active').map(documentId)).toEqual([sourceId]);
  const restored = (await findExpense(request, sourceId))!;
  expect(restored.fields).toMatchObject({ merchant: { stringValue: '분할 장보기' }, memo: { stringValue: '원본 메모' }, amount: { integerValue: '10001' } });
  expect(restored.fields?.tags?.arrayValue?.values).toEqual(expectedTags);
});

test('[SPL-001][LED-008][LED-009] 세 항목 분리는 마지막 잔액과 역방향 입력·삭제를 자동 조정하고 화면의 10,000·8,000·13,000원을 그대로 저장한다', async ({ page, request }) => {
  const householdId = await createFinanceHousehold(page, request);
  const original = await addExpenseThroughUi(page, request, { merchant: '세 항목 장보기', amount: 31000, category: '생활비' });
  const sourceId = documentId(original);
  await (await openExpenseEdit(page, sourceId)).getByRole('button', { name: '분리', exact: true }).click();
  const split = page.getByRole('dialog', { name: '지출 내역 분리', exact: true });
  const items = split.getByRole('group', { name: /^항목 \d+$/ });
  const amount = (index: number) => items.nth(index).getByLabel(`항목 ${index + 1} 금액`);
  await split.getByRole('button', { name: '항목 추가', exact: true }).click();
  await expect(items).toHaveCount(3);
  await amount(0).fill('10000');
  await expect(amount(1)).toHaveValue('15500');
  await expect(amount(2)).toHaveValue('5500');
  await amount(1).fill('8000');
  await expect(amount(0)).toHaveValue('10000');
  await expect(amount(2)).toHaveValue('13000');

  // 마지막을 직접 수정하면 바로 앞 항목만 보정하고 첫 항목은 유지합니다.
  await amount(2).fill('12000');
  await expect(amount(0)).toHaveValue('10000');
  await expect(amount(1)).toHaveValue('9000');
  await expect(amount(2)).toHaveValue('12000');
  await amount(1).fill('8000');
  await expect(amount(2)).toHaveValue('13000');

  // 입력한 인덱스가 삭제되어도 예전 표시값이 남지 않고 남은 마지막이 잔액을 받습니다.
  await split.getByRole('button', { name: '항목 2 삭제', exact: true }).click();
  await expect(items).toHaveCount(2);
  await expect(amount(0)).toHaveValue('10000');
  await expect(amount(1)).toHaveValue('21000');
  await expect(items.nth(1).getByText('21,000원', { exact: true })).toBeVisible();
  await split.getByRole('button', { name: '항목 추가', exact: true }).click();
  await expect(items).toHaveCount(3);
  await amount(1).fill('8000');
  await expect(amount(0)).toHaveValue('10000');
  await expect(amount(1)).toHaveValue('8000');
  await expect(amount(2)).toHaveValue('13000');
  await expect(split.getByText('31,000원 / 31,000원', { exact: true })).toBeVisible();

  const submitted = page.waitForResponse(response => response.url().endsWith('/executeHouseholdCommand')
    && response.request().postDataJSON()?.data?.command === 'ledger.split-transaction.v1');
  await split.getByRole('button', { name: '나누기', exact: true }).click();
  const response = await submitted;
  const payload = response.request().postDataJSON().data.payload;
  expect(payload.items.map((item: { amountInWon: number }) => item.amountInWon)).toEqual([10000, 8000, 13000]);
  const wire = (await response.json()).result;
  expect(wire.result, JSON.stringify(wire.result)).toMatchObject({ kind: 'succeeded' });
  expect(new Set(wire.result.value.transactionIds).size).toBe(3);

  const canonical = await readFirestoreCollection(request, `households/${householdId}/ledgerTransactions`);
  const children = canonical.filter(doc => textField(doc, 'derivedFromTransactionId') === sourceId && textField(doc, 'lifecycleState') === 'active');
  expect(children).toHaveLength(3);
  expect(children.map(doc => integerField(doc, 'amountInWon')).sort((a, b) => a - b)).toEqual([8000, 10000, 13000]);
  expect(children.reduce((sum, doc) => sum + integerField(doc, 'amountInWon'), 0)).toBe(31000);
  expect(canonical.find(doc => documentId(doc) === sourceId)?.fields).toMatchObject({ lifecycleState: { stringValue: 'superseded' }, amountInWon: { integerValue: '31000' } });
  const visible = (await readExpenseDocuments(request)).filter(doc => textField(doc, 'lifecycleState') === 'active');
  expect(visible.map(documentId).sort()).toEqual(children.map(documentId).sort());
  expect(visible.map(doc => integerField(doc, 'amount')).sort((a, b) => a - b)).toEqual([8000, 10000, 13000]);
});

test('[SPL-002][SPL-003][SPL-004][SPL-005][T-LED-012][LED-012] 기존 지출 월 분할·개월 변경·취소는 내림 금액·태그와 원본 복원을 보존한다', async ({ page, request }) => {
  await createFinanceHousehold(page, request);
  const original = await addExpenseThroughUi(page, request, { merchant: '월분할 가전', amount: 10001, date: '2026-01-31', memo: '보존 메모', tags: ['이사준비'] });
  const expectedTags = [{ stringValue: '이사준비' }];
  expect(original.fields?.tags?.arrayValue?.values).toEqual(expectedTags);
  const sourceId = documentId(original);
  let edit = await openExpenseEdit(page, sourceId);
  await edit.getByTitle('월별 분할').click();
  await edit.locator('input[type="number"][min="2"]').fill('3');
  await edit.getByRole('button', { name: '분할 적용' }).click();
  let children: Awaited<ReturnType<typeof readExpenseDocuments>> = [];
  await expect.poll(async () => {
    children = (await readExpenseDocuments(request)).filter(doc => textField(doc, 'splitOriginalId') === sourceId && textField(doc, 'lifecycleState') === 'active');
    return children.length;
  }).toBe(3);
  expect(children.map(doc => textField(doc, 'date')).sort()).toEqual(['2026-01-31', '2026-02-28', '2026-03-31']);
  expect(children.map(doc => integerField(doc, 'amount'))).toEqual([3333, 3333, 3333]);
  expect(new Set(children.map(doc => textField(doc, 'splitGroupId'))).size).toBe(1);
  for (const child of children) expect(child.fields?.tags?.arrayValue?.values).toEqual(expectedTags);
  edit = await openExpenseEdit(page, documentId(children[0]));
  await edit.getByRole('button', { name: '개월 수 변경' }).click();
  await edit.locator('input[type="number"][min="2"]').fill('2');
  await edit.getByRole('button', { name: '변경', exact: true }).click();
  await page.getByRole('dialog', { name: '분할 개월 수 변경' }).getByRole('button', { name: '변경', exact: true }).click();
  await expect.poll(async () => {
    children = (await readExpenseDocuments(request)).filter(doc => textField(doc, 'splitOriginalId') === sourceId && textField(doc, 'lifecycleState') === 'active');
    return children.map(doc => integerField(doc, 'amount'));
  }).toEqual([5000, 5000]);
  for (const child of children) expect(child.fields?.tags?.arrayValue?.values).toEqual(expectedTags);
  edit = await openExpenseEdit(page, documentId(children[0]));
  await edit.getByRole('button', { name: '분할 취소' }).click();
  await expect(edit).toHaveCount(0);
  await expect.poll(async () => textField((await findExpense(request, sourceId))!, 'lifecycleState')).toBe('active');
  expect((await findExpense(request, sourceId))?.fields).toMatchObject({ amount: { integerValue: '10001' }, date: { stringValue: '2026-01-31' }, memo: { stringValue: '보존 메모' } });
  expect((await findExpense(request, sourceId))?.fields?.tags?.arrayValue?.values).toEqual(expectedTags);
});

test('[T-SPL-004][T-SPL-005][SPL-003][SPL-004][LED-008] 한 달만 수정돼도 이전 버전의 개월 변경·취소를 전부 거절하고 최신 내역으로 재시도하면 총액을 보존한다', async ({ page, request }) => {
  const householdId = await createFinanceHousehold(page, request);
  const { idToken } = await signInTestAccount(request);
  const original = await addExpenseThroughUi(page, request, { merchant: '월분할 경합', amount: 12000, memo: '원본 메모' });
  const sourceId = documentId(original);
  const edit = await openExpenseEdit(page, sourceId);
  await edit.getByTitle('월별 분할').click();
  await edit.locator('input[type="number"][min="2"]').fill('3');
  await edit.getByRole('button', { name: '분할 적용' }).click();

  const ledger = async () => Object.fromEntries((await readExpenseDocuments(request)).map(doc => [documentId(doc), doc.fields]));
  async function openLatestAfterConflict(months: number, command: string, options: { months?: number } = {}) {
    const readParts = async () => (await readExpenseDocuments(request))
      .filter(doc => textField(doc, 'splitOriginalId') === sourceId && textField(doc, 'lifecycleState') === 'active')
      .sort((a, b) => integerField(a, 'splitIndex') - integerField(b, 'splitIndex'));
    await expect.poll(async () => (await readParts()).length).toBe(months);
    const parts = await readParts();
    expect(parts.map(doc => integerField(doc, 'amountInWon'))).toEqual(Array(months).fill(12000 / months));
    const splitGroupId = textField(parts[0], 'splitGroupId');
    const expectedVersions = Object.fromEntries(parts.map(doc => [documentId(doc), integerField(doc, 'aggregateVersion')]));

    // 첫 달에서 그룹을 조회한 직후 다른 기기가 두 번째 달만 먼저 저장합니다.
    const transactionId = documentId(parts[1]);
    const memo = `${months}개월 중 두 번째 달 수정`;
    await executeHouseholdCommand(request, {
      idToken, householdId, command: 'ledger.update-transaction.v1',
      payload: { transactionId, expectedVersion: expectedVersions[transactionId], patch: { memo } },
    });
    const before = await ledger();
    expect(before[sourceId]).toMatchObject({
      lifecycleState: { stringValue: 'superseded' }, amountInWon: { integerValue: '12000' },
    });
    expect(before[transactionId]).toMatchObject({
      memo: { stringValue: memo }, aggregateVersion: { integerValue: String(expectedVersions[transactionId] + 1) },
    });
    await expect(executeHouseholdCommand(request, {
      idToken, householdId, command, payload: { splitGroupId, expectedVersions, ...options },
    })).rejects.toThrow(/VERSION_MISMATCH/);
    expect(await ledger()).toEqual(before);
    return openExpenseEdit(page, documentId(parts[0]));
  }

  const change = await openLatestAfterConflict(3, 'ledger.reconfigure-monthly-split.v1', { months: 2 });
  await change.getByRole('button', { name: '개월 수 변경' }).click();
  await change.locator('input[type="number"][min="2"]').fill('2');
  await change.getByRole('button', { name: '변경', exact: true }).click();
  await page.getByRole('dialog', { name: '분할 개월 수 변경' }).getByRole('button', { name: '변경', exact: true }).click();

  const cancel = await openLatestAfterConflict(2, 'ledger.cancel-monthly-split.v1');
  await cancel.getByRole('button', { name: '분할 취소' }).click();
  await expect(cancel).toHaveCount(0);
  await expect.poll(ledger).toEqual({
    [sourceId]: expect.objectContaining({
      lifecycleState: { stringValue: 'active' }, amountInWon: { integerValue: '12000' }, memo: { stringValue: '원본 메모' },
    }),
  });
});

test('[SPL-006][SPL-005][T-LED-012][LED-012] 신규 월 분할은 메모·태그·수동 카드·생성자를 보존하고 나머지만 버린다', async ({ page, request }) => {
  await createFinanceHousehold(page, request);
  const add = await openAddTransaction(page);
  await add.getByPlaceholder('가맹점명을 입력하세요').fill('신규 할부');
  await add.locator('input[type="number"]').fill('10001');
  await add.locator('input[type="date"]').fill(seoulDate());
  await add.getByPlaceholder('메모를 입력하세요').fill('할부 메모');
  await add.getByLabel('태그', { exact: true }).fill('이사준비');
  await add.getByRole('button', { name: '태그 추가', exact: true }).click();
  await add.getByTitle('월별 분할').click();
  await add.locator('input[type="number"][min="2"]').fill('3');
  await add.getByRole('button', { name: '추가', exact: true }).click();
  let children: Awaited<ReturnType<typeof readExpenseDocuments>> = [];
  await expect.poll(async () => {
    children = (await readExpenseDocuments(request)).filter(doc => textField(doc, 'lifecycleState') === 'active');
    return children.length;
  }).toBe(3);
  for (const child of children) {
    expect(child.fields).toMatchObject({ amount: { integerValue: '3333' }, memo: { stringValue: '할부 메모' }, cardType: { stringValue: 'manual' } });
    expect(textField(child, 'creatorMemberId')).toBeTruthy();
    expect(textField(child, 'merchant')).toMatch(/신규 할부.*[123].*3/);
    expect(child.fields?.tags?.arrayValue?.values).toEqual([{ stringValue: '이사준비' }]);
  }
});

test('[MRG-001][MRG-002][LED-008][LED-009][T-LED-012][LED-012] 실제 drag로 연속 합치면 태그가 중복 없이 모이고 되돌리면 세 원본의 ID와 개별 금액·메모·태그가 복원된다', async ({ page, request }) => {
  const householdId = await createFinanceHousehold(page, request);
  const originals = [];
  for (const [merchant, amount, memo, tag] of [['합치기 A', 1100, '첫 메모', '숙박'], ['합치기 B', 2200, '둘 메모', '식비'], ['합치기 C', 3300, '셋 메모', '교통']] as const) {
    const original = await addExpenseThroughUi(page, request, { merchant, amount, memo, date: seoulDate(0, 1), tags: ['2026부산여행', tag] });
    expect(original.fields?.tags?.arrayValue?.values).toEqual([{ stringValue: '2026부산여행' }, { stringValue: tag }]);
    originals.push(original);
  }
  await page.goto('/');
  await page.getByTestId(/^calendar-day-/).first().click();
  const item = (merchant: string) => page.getByTestId('expense-item').filter({ hasText: merchant });
  await item('합치기 B').dragTo(item('합치기 A'));
  await expect(item('합치기 A')).toContainText('3,300원');
  await expect(item('합치기 B')).toHaveCount(0);
  // 저장 중에는 UI가 다음 drag를 비활성화합니다. 실제 다시 활성화된 뒤
  // 새 merged ID/version으로 다음 합치기를 실행합니다.
  await expect(item('합치기 A')).toHaveAttribute('draggable', 'true');
  await expect(item('합치기 C')).toHaveAttribute('draggable', 'true');
  await item('합치기 C').dragTo(item('합치기 A'));
  await expect(item('합치기 A')).toContainText('6,600원');
  await expect(page.getByTestId('expense-item')).toHaveCount(1);
  await expect(item('합치기 A')).toHaveAttribute('draggable', 'true');
  // 구조변경은 원본을 단일 원장에 보존하고 lifecycleState로 화면에서 제외합니다.
  const canonical = await readFirestoreCollection(request, `households/${householdId}/ledgerTransactions`);
  for (const original of originals) expect(textField(canonical.find(doc => documentId(doc) === documentId(original))!, 'lifecycleState')).toBe('superseded');
  const merged = canonical.find(doc => textField(doc, 'lifecycleState') === 'active');
  expect(merged?.fields?.tags?.arrayValue?.values?.map(value => value.stringValue).sort()).toEqual(['2026부산여행', '숙박', '식비', '교통'].sort());
  await item('합치기 A').click();
  await page.getByRole('dialog', { name: '지출 수정' }).getByRole('button', { name: '합치기 되돌리기' }).click();
  await page.getByRole('dialog', { name: '합치기 되돌리기' }).getByRole('button', { name: '진행', exact: true }).click();
  await expect.poll(async () => (await readExpenseDocuments(request)).filter(doc => textField(doc, 'lifecycleState') === 'active').map(documentId).sort()).toEqual(originals.map(documentId).sort());
  for (const original of originals) {
    const restored = (await findExpense(request, documentId(original)))!;
    expect(integerField(restored, 'amount')).toBe(integerField(original, 'amount'));
    expect(textField(restored, 'memo')).toBe(textField(original, 'memo'));
    expect(restored.fields?.tags?.arrayValue?.values).toEqual(original.fields?.tags?.arrayValue?.values);
    await expect(item(textField(original, 'merchant')!)).toBeVisible();
  }
});
