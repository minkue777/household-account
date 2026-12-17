import { test, expect } from '@playwright/test';
import { createHouseholdThroughUi, firestoreFields, resetTestAccount, writeFirestoreFixture } from './emulator';
import { records, paymentCommand, rawNotification, registerCard, submitRaw } from './payment-helpers';
import { addCategoryThroughUi, openExpenseEdit, textField } from './finance-helpers';

test.beforeEach(resetTestAccount);

test('[CARD-001][CARD-002][CARD-005] 카드 등록·중복 안내·끝 번호 수정·삭제가 실제 등록부와 연결되고 과거 지출 카드는 유지된다', async ({ page, request }) => {
  const actor = await createHouseholdThroughUi(page);
  await page.goto('/settings');
  await page.getByRole('button', { name: /^카드 등록/ }).click();
  await page.getByRole('button', { name: '카드 등록', exact: true }).click();
  await page.getByRole('button', { name: '국민', exact: true }).click();
  await page.getByPlaceholder('예: 1234').fill('1234');
  await page.getByRole('button', { name: '저장', exact: true }).click();
  await expect(page.locator('[data-card-id]')).toHaveCount(1);
  const id = await page.locator('[data-card-id]').getAttribute('data-card-id');
  const captured = await submitRaw(request, actor, rawNotification());
  expect(captured.transactionResult.kind).toBe('created');
  await page.getByRole('button', { name: '카드 등록', exact: true }).click();
  await page.getByRole('button', { name: '국민', exact: true }).click();
  await page.getByPlaceholder('예: 1234').fill('1234');
  await page.getByRole('button', { name: '저장', exact: true }).click();
  await expect(page.getByText('이미 등록된 카드입니다.')).toBeVisible();
  expect((await records(request, `households/${actor.householdId}/registeredCards`)).filter(row => row.lifecycle !== 'retired')).toHaveLength(1);
  await page.getByRole('button', { name: '취소', exact: true }).click();
  await page.locator(`[data-card-id="${id}"]`).click();
  const editor = page.getByRole('dialog', { name: '등록 카드 수정' });
  const number = editor.getByLabel('카드번호 끝 4자리');
  await expect(number).toHaveValue('1234');
  await number.fill('5678');
  await editor.getByRole('button', { name: '삭제' }).click();
  const confirmation = page.getByRole('dialog', { name: '등록 카드 삭제' });
  await expect(confirmation).toContainText('1234');
  await confirmation.getByRole('button', { name: '취소' }).click();
  await expect(number).toHaveValue('5678');
  await editor.getByRole('button', { name: '저장', exact: true }).click();
  await expect(page.locator(`[data-card-id="${id}"]`)).toContainText('5678');
  const afterEdit = await submitRaw(request, actor, rawNotification({ merchant: '수정 카드 거래', card: '5678' }));
  expect(afterEdit.transactionResult.kind).toBe('created');
  const saved = (await records(request, `households/${actor.householdId}/registeredCards`)).find(row => row.id === id)!;
  await expect(paymentCommand(request, actor, 'payment-configuration.update-card.v1', { cardId: id, expectedVersion: saved.aggregateVersion,
    changes: { cardLabel: '삼성' } })).rejects.toThrow('CARD_IDENTITY_CHANGE_REQUIRES_REREGISTRATION');
  await page.locator(`[data-card-id="${id}"]`).click();
  await editor.getByRole('button', { name: '삭제', exact: true }).click();
  await expect(confirmation).toContainText('5678');
  await confirmation.getByRole('button', { name: '삭제', exact: true }).click();
  await expect(page.locator('[data-card-id]')).toHaveCount(0);
  const expense = (await records(request, `households/${actor.householdId}/ledgerTransactions`)).find(row => row.id === captured.transactionResult.transactionId)!;
  expect(expense.cardDisplay).toContain('1234');
  const retired = await submitRaw(request, actor, rawNotification({ merchant: '삭제 카드 거래', card: '5678' }));
  expect(retired.transactionResult.kind).toBe('rejected');
});

test('[CARD-001] IBK기업카드 등록 후 끝 번호가 유지되고 같은 페이북 결제와 연결된다', async ({ page, request }) => {
  const actor = await createHouseholdThroughUi(page);
  await page.goto('/settings');
  const open = () => page.getByRole('button', { name: /^카드 등록/ }).click();
  await open();
  await page.getByRole('button', { name: '카드 등록', exact: true }).click();
  const ibk = page.getByRole('button', { name: 'IBK기업카드', exact: true });
  await ibk.click();
  await page.getByLabel('카드번호 끝 4자리').fill('0234');
  await expect(ibk).toContainText('0234');
  await page.getByRole('button', { name: '저장', exact: true }).click();
  const registered = page.getByRole('button', { name: 'IBK기업카드 (0234) 수정' });
  await expect(registered).toBeVisible();
  await page.reload();
  await open();
  await registered.click();
  await expect(page.getByLabel('카드번호 끝 4자리')).toHaveValue('0234');

  const raw = rawNotification();
  raw.packageName = 'kvp.jjy.MispAndroid320';
  raw.notification.title = '페이북';
  raw.notification.textLines = ['IBK기업카드(0234)', '테스트 문구점에서 7,900원 사용'];
  expect((await submitRaw(request, actor, raw)).transactionResult.kind).toBe('created');
});

test('[CARD-001] 간편결제 로고와 지역화폐 끝 번호가 등록과 재진입 때 일치한다', async ({ page }) => {
  await createHouseholdThroughUi(page);
  await page.goto('/settings');
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const open = () => page.getByRole('button', { name: /^카드 등록/ }).click();
  await open();
  await button('간편결제').click();
  const logos = new Set<string>();
  for (const label of ['네이버페이', '카카오페이', '토스']) {
    await button('카드 등록').click();
    await button(label).click();
    await expect(button(label)).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('[data-card-id]')).toHaveCount(0);
    await expect(page.getByPlaceholder('예: 1234')).toHaveCount(0);
    const logo = button(label).locator('img');
    await expect.poll(() => logo.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    const src = await logo.getAttribute('src');
    logos.add(src!);
    await button('저장').click();
    await expect(button(label + ' 수정').locator('img')).toHaveAttribute('src', src!);
  }
  expect(logos.size).toBe(3);
  await button('지역화폐').click();
  await button('카드 등록').click();
  await button('세종지역화폐').click();
  await page.getByPlaceholder('예: 1234').fill('0234');
  await expect(button('세종지역화폐')).toContainText('0234');
  await button('저장').click();
  await expect(page.locator('[data-card-id]')).toContainText('0234');
  await page.reload();
  await open();
  await button('지역화폐').click();
  await expect(page.locator('[data-card-id]')).toContainText('0234');
  await button('간편결제').click();
  await expect(page.locator('[data-card-id] img')).toHaveCount(3);
});

test('[T-CARD-003][CARD-003] 실제 카드 길게 끌기 순서는 재진입에도 유지되고 서버는 누락된 전체 순서를 거부한다', async ({ page, request }) => {
  const actor = await createHouseholdThroughUi(page);
  const left = await registerCard(request, actor, '국민', '1234');
  const right = await registerCard(request, actor, '삼성', '5678');
  await page.goto('/settings');
  await page.getByRole('button', { name: /^카드 등록/ }).click();
  const items = page.locator('[data-card-id]');
  await expect(items).toHaveCount(2);
  const first = await items.first().boundingBox();
  const last = await items.last().boundingBox();
  expect(first).not.toBeNull(); expect(last).not.toBeNull();
  await page.mouse.move(first!.x + first!.width / 2, first!.y + first!.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(300); // Product long-press threshold is 240 ms.
  await page.mouse.move(last!.x + last!.width / 2, last!.y + last!.height / 2, { steps: 10 });
  await page.mouse.up();
  await expect(items.first()).toHaveAttribute('data-card-id', right.cardId);
  await page.reload();
  await page.getByRole('button', { name: /^카드 등록/ }).click();
  await expect(items.first()).toHaveAttribute('data-card-id', right.cardId);
  const meta = (await records(request, `households/${actor.householdId}/paymentConfigurationMeta`)).find(row => row.id === 'registered-cards')!;
  await expect(paymentCommand(request, actor, 'payment-configuration.reorder-cards.v1', { cardIds: [left.cardId], expectedCollectionVersion: meta.collectionVersions[`${actor.householdId}:${actor.memberId}`] })).rejects.toThrow('INCOMPLETE_CARD_SET');
});

test('[T-MER-006][MER-001][MER-003][MER-005][CAT-004] 기억하기는 기존 exact 카테고리를 갱신하고 가맹점·메모를 보존하며 새 가맹점의 exact를 만든다', async ({ page, request }) => {
  const actor = await createHouseholdThroughUi(page);
  const category = await addCategoryThroughUi(page, request, '간식/디저트/커피');
  const categoryId = textField(category, 'categoryId')!;
  await registerCard(request, actor);
  await page.goto('/settings');
  await page.getByRole('button', { name: /^가맹점 규칙/ }).click();
  await page.getByRole('button', { name: '새 규칙 추가', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '새 규칙 추가' })).toBeVisible();
  await page.getByPlaceholder('예: 스타벅스, 효성에프엠에스').fill(' cafe, 커피점 ');
  await page.getByRole('button', { name: '일치', exact: true }).click();
  await page.getByPlaceholder('비워두면 원본 가맹점명 유지').fill('우리 카페');
  const categoryButton = page.getByRole('button', { name: '간식/디저트/커피', exact: true });
  await expect(categoryButton).toHaveText('간식/디저트/커피');
  await categoryButton.click();
  await expect(categoryButton).toHaveAttribute('aria-pressed', 'true');
  await page.getByPlaceholder('자동으로 추가될 메모').fill('원두');
  await page.getByRole('button', { name: '추가', exact: true }).click();
  await expect(page.getByText('cafe, 커피점', { exact: true })).toBeVisible();
  const captured = await submitRaw(request, actor, rawNotification({ merchant: 'CAFE' }));
  expect(captured.transactionResult.quickEditSnapshot).toMatchObject({ categoryId, merchant: '우리 카페', memo: '원두' });
  const edit = await openExpenseEdit(page, captured.transactionResult.transactionId);
  await expect(edit.getByRole('button', { name: '간식/디저트/커피', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await edit.getByRole('button', { name: '식비', exact: true }).click();
  await edit.getByText('이 가맹점 기억하기', { exact: true }).click();
  await edit.getByRole('button', { name: '저장', exact: true }).click();
  await expect.poll(async () => (await records(request, `households/${actor.householdId}/ledgerTransactions`)).find(row => row.id === captured.transactionResult.transactionId)?.categoryId).toBe('food');
  // 저장 전에 수집 Projection을 읽었어도 다음 알림은 수정한 규칙으로 분류해야 합니다.
  const next = await submitRaw(request, actor, rawNotification({ merchant: 'CAFE', amount: 15000 }));
  expect(next.transactionResult.quickEditSnapshot).toMatchObject({ categoryId: 'food', merchant: '우리 카페', memo: '원두' });
  const savedRules = await records(request, `households/${actor.householdId}/merchantRules`);
  expect(savedRules).toHaveLength(1);
  expect(savedRules[0].keyword.toLowerCase()).toContain('cafe');
  expect(savedRules[0]).toMatchObject({ aggregateVersion: 2, active: true, mapping: { categoryId: 'food', merchant: '우리 카페', memo: '원두' } });

  await page.goto('/settings');
  await page.getByRole('button', { name: /^가맹점 규칙/ }).click();
  const ruleRow = page.getByRole('button', { name: 'cafe, 커피점 규칙 수정' }).locator('../..');
  await expect(ruleRow).toContainText('식비');

  const uncheckedEdit = await openExpenseEdit(page, next.transactionResult.transactionId);
  await uncheckedEdit.getByRole('button', { name: '생활비', exact: true }).click();
  await expect(uncheckedEdit.getByRole('checkbox')).not.toBeChecked();
  await uncheckedEdit.getByRole('button', { name: '저장', exact: true }).click();
  await expect.poll(async () => (await records(request, `households/${actor.householdId}/ledgerTransactions`)).find(row => row.id === next.transactionResult.transactionId)?.categoryId).toBe('living');
  expect(await records(request, `households/${actor.householdId}/merchantRules`)).toEqual(savedRules);
  const otherToken = await submitRaw(request, actor, rawNotification({ merchant: '커피점', amount: 16000 }));
  expect(otherToken.transactionResult.quickEditSnapshot).toMatchObject({ categoryId: 'food', merchant: '우리 카페', memo: '원두' });

  const fresh = await submitRaw(request, actor, rawNotification({ merchant: '새 기억 가맹점', amount: 16000 }));
  expect(fresh.transactionResult.quickEditSnapshot.categoryId).toBe('etc');
  const freshEdit = await openExpenseEdit(page, fresh.transactionResult.transactionId);
  await freshEdit.getByRole('button', { name: '식비', exact: true }).click();
  await freshEdit.getByText('이 가맹점 기억하기', { exact: true }).click();
  await freshEdit.getByRole('button', { name: '저장', exact: true }).click();
  // 모달은 낙관적으로 닫힙니다. 후속 수집 전 실제 원장+규칙 transaction 완료를 관측합니다.
  await expect.poll(async () => (await records(request, `households/${actor.householdId}/ledgerTransactions`)).find(row => row.id === fresh.transactionResult.transactionId)?.categoryId).toBe('food');
  const rememberedRules = await records(request, `households/${actor.householdId}/merchantRules`);
  expect(rememberedRules).toHaveLength(2);
  expect(rememberedRules.find(row => row.keyword === '새 기억 가맹점')).toMatchObject({ matchType: 'exact', mapping: { categoryId: 'food' } });
  const rememberedCapture = await submitRaw(request, actor, rawNotification({ merchant: '새 기억 가맹점', amount: 17000 }));
  expect(rememberedCapture.transactionResult.quickEditSnapshot.categoryId).toBe('food');
});

test('[MER-001][MER-002][MER-007] 규칙은 좁은 매칭을 우선하며 중복 거절·카테고리 보관이 서버 저장에 반영된다', async ({ page, request }) => {
  const actor = await createHouseholdThroughUi(page);
  await registerCard(request, actor);
  const category = await paymentCommand(request, actor, 'category.create.v1', { category: { label: '규칙 카테고리', color: '#F9A8D4' } });
  for (const [matchType, keyword, merchant] of [['contains', 'CAFE', '포함'], ['endsWith', 'CAFE', '끝'], ['startsWith', 'CAFE', '시작'], ['exact', 'CAFE', '정확']]) {
    await paymentCommand(request, actor, 'payment-configuration.create-merchant-rule.v1', { rule: {
      merchantKeyword: keyword, matchType, mapping: { merchant, category: category.categoryId },
    } });
  }
  const first = await submitRaw(request, actor, rawNotification({ merchant: 'CAFE' }));
  expect(first.transactionResult.quickEditSnapshot).toMatchObject({ merchant: '정확', categoryId: category.categoryId });
  await expect(paymentCommand(request, actor, 'payment-configuration.create-merchant-rule.v1', { rule: { merchantKeyword: 'cafe, OTHER', matchType: 'exact', mapping: { category: 'etc' } } })).rejects.toThrow('RULE_ALREADY_EXISTS');
  const catalog = (await records(request, `households/${actor.householdId}/categoryCatalog`)).find(row => row.id === 'current')!;
  const cat = catalog.categories.find((row: { categoryId: string }) => row.categoryId === category.categoryId)!;
  await paymentCommand(request, actor, 'category.archive.v1', { categoryId: category.categoryId, expectedVersion: cat.aggregateVersion ?? cat.version });
  const next = await submitRaw(request, actor, rawNotification({ merchant: 'CAFE', amount: 15500 }));
  expect(next.transactionResult.quickEditSnapshot.categoryId).not.toBe(category.categoryId);
  expect(next.transactionResult.quickEditSnapshot.merchant).toBe('정확');
  const projection = (await records(request, `households/${actor.householdId}/runtimeProjections`)).find(row => row.id === 'payment-capture-configuration-v1')!;
  expect(projection.activeCategoryIds).not.toContain(category.categoryId);
});

test('[MER-001][MER-003][MER-004] 모바일 규칙 목록의 수정·삭제는 새 수집 결과와 새로고침에 반영된다', async ({ page, request }, testInfo) => {
  await page.setViewportSize({ width: 393, height: 852 });
  const actor = await createHouseholdThroughUi(page);
  await registerCard(request, actor);
  const teaKeyword = 'TEA,메가엠지씨,메가MGC,컴포즈,스타벅스,투썸플레이스,커피빈';
  const tea = await paymentCommand(request, actor, 'payment-configuration.create-merchant-rule.v1', { rule: { merchantKeyword: teaKeyword, matchType: 'contains', mapping: { merchant: '차 규칙', category: 'food' } } });
  const cafeKeyword = '지에스더프레시';
  const cafe = await paymentCommand(request, actor, 'payment-configuration.create-merchant-rule.v1', { rule: { merchantKeyword: cafeKeyword, matchType: 'contains', mapping: { merchant: '커피 규칙', category: 'fixed' } } });
  await page.goto('/settings');
  await page.getByRole('button', { name: /^가맹점 규칙/ }).click();
  const section = page.getByRole('button', { name: /^가맹점 규칙/ });
  await expect(page.getByRole('button', { name: /우선순위|순서 변경/ })).toHaveCount(0);
  for (const width of [360, 393]) {
    await page.setViewportSize({ width, height: 852 });
    await section.evaluate(element => element.scrollIntoView({ block: 'start' }));
    for (const keyword of [teaKeyword, cafeKeyword]) {
      for (const action of ['규칙 수정', '규칙 삭제']) {
        await expect(page.getByRole('button', { name: `${keyword} ${action}`, exact: true })).toBeInViewport({ ratio: 1 });
      }
    }
    const keyword = page.getByText(cafeKeyword, { exact: true });
    await expect(keyword).toBeVisible();
    expect(await keyword.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    const description = page.getByText('→ 커피 규칙 · 고정비', { exact: true });
    await expect(description).toBeVisible();
    expect(await description.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    await section.locator('..').screenshot({ path: testInfo.outputPath(`merchant-rules-${width}.png`) });
  }
  const priorities = (await records(request, `households/${actor.householdId}/merchantRules`)).sort((left, right) => right.priority - left.priority);
  const preferredKeyword = priorities[0].keyword;
  const preferredId = preferredKeyword === teaKeyword ? tea.ruleId : cafe.ruleId;
  const otherId = preferredKeyword === teaKeyword ? cafe.ruleId : tea.ruleId;
  const rawMerchant = `TEA ${cafeKeyword}`;
  const first = await submitRaw(request, actor, rawNotification({ merchant: rawMerchant }));
  expect(first.transactionResult.quickEditSnapshot.merchant).toBe(preferredKeyword === teaKeyword ? '차 규칙' : '커피 규칙');
  await page.getByRole('button', { name: `${preferredKeyword} 규칙 수정`, exact: true }).click();
  const editor = page.getByRole('dialog', { name: '규칙 편집' });
  const options = editor.getByRole('group', { name: '매칭 방식' }).getByRole('button');
  await expect(options).toHaveText(['포함', '일치', '시작', '종료']);
  for (const width of [320, 393]) {
    await page.setViewportSize({ width, height: width === 320 ? 568 : 852 });
    const tops = await options.evaluateAll(elements => elements.map(el => el.getBoundingClientRect().top));
    expect(new Set(tops).size).toBe(1);
    expect(await editor.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await expect(editor.getByRole('button', { name: '저장', exact: true })).toBeInViewport({ ratio: 1 });
    await editor.screenshot({ path: testInfo.outputPath(`merchant-edit-${width}.png`) });
  }
  await page.getByPlaceholder('비워두면 원본 가맹점명 유지').fill('수정한 규칙');
  await page.getByPlaceholder('자동으로 추가될 메모').fill('설정에서 수정한 메모');
  await page.getByRole('button', { name: '생활비', exact: true }).click();
  await expect(page.getByRole('button', { name: '생활비', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: '저장', exact: true }).click();
  await expect(page.getByText('수정한 규칙', { exact: true })).toBeVisible();
  await expect(section.locator('..').getByRole('img', { name: '생활비', exact: true })).toHaveText('생활');
  const changed = await submitRaw(request, actor, rawNotification({ merchant: rawMerchant, amount: 13000 }));
  expect(changed.transactionResult.quickEditSnapshot).toMatchObject({ merchant: '수정한 규칙', categoryId: 'living', memo: '설정에서 수정한 메모' });
  await page.reload();
  await page.getByRole('button', { name: /^가맹점 규칙/ }).click();
  await expect(page.getByText('수정한 규칙', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: `${preferredKeyword} 규칙 수정`, exact: true }).click();
  await page.getByPlaceholder('비워두면 원본 가맹점명 유지').fill('');
  await page.getByPlaceholder('자동으로 추가될 메모').fill('');
  await page.getByRole('button', { name: '저장', exact: true }).click();
  await expect.poll(async () => (await records(request, `households/${actor.householdId}/merchantRules`)).find(row => row.id === preferredId)?.mapping).toEqual({ categoryId: 'living' });
  const cleared = await submitRaw(request, actor, rawNotification({ merchant: rawMerchant, amount: 13500 }));
  expect(cleared.transactionResult.quickEditSnapshot).toMatchObject({ merchant: rawMerchant, categoryId: 'living', memo: '' });
  expect((await records(request, `households/${actor.householdId}/merchantRules`)).find(row => row.id === preferredId)?.priority).toBe(priorities[0].priority);
  await page.getByRole('button', { name: `${preferredKeyword} 규칙 삭제`, exact: true }).click();
  await page.getByRole('dialog', { name: '가맹점 규칙 삭제' }).getByRole('button', { name: '삭제', exact: true }).click();
  await expect(page.getByRole('button', { name: `${preferredKeyword} 규칙 수정`, exact: true })).toHaveCount(0);
  const afterDelete = await submitRaw(request, actor, rawNotification({ merchant: rawMerchant, amount: 14000 }));
  expect(afterDelete.transactionResult.quickEditSnapshot.merchant).toBe(preferredKeyword === teaKeyword ? '커피 규칙' : '차 규칙');
  const remaining = await records(request, `households/${actor.householdId}/merchantRules`);
  expect(remaining.map(row => row.id)).toEqual([otherId]);
  expect(remaining.map(row => row.id)).not.toContain(preferredId);
});

test('[MER-006][MER-002] 이전 규칙을 이관한 canonical 문서만 정확·포함·기본 카테고리에 반영하고 legacy 원본은 보존한다', async ({ page, request }) => {
  const actor = await createHouseholdThroughUi(page);
  await registerCard(request, actor);
  await writeFirestoreFixture(request, 'merchant_rules/legacy-exact', firestoreFields({ householdId: actor.householdId, merchantKeyword: 'LEGACY CAFE', exactMatch: true, category: 'food', isActive: true }));
  await writeFirestoreFixture(request, 'merchant_rules/legacy-contains', firestoreFields({ householdId: actor.householdId, merchantKeyword: 'LEGACY', exactMatch: false, category: 'fixed', priority: 10, isActive: true }));
  await writeFirestoreFixture(request, 'merchant_rules/legacy-disabled', firestoreFields({ householdId: actor.householdId, merchantKeyword: '중지 CAFE', exactMatch: true, category: 'food', active: false }));
  await writeFirestoreFixture(request, `households/${actor.householdId}/merchantRules/legacy-exact`, firestoreFields({ householdId: actor.householdId, keyword: 'LEGACY CAFE', matchType: 'exact', mapping: { categoryId: 'food' }, active: true, aggregateVersion: 1 }));
  await writeFirestoreFixture(request, `households/${actor.householdId}/merchantRules/legacy-contains`, firestoreFields({ householdId: actor.householdId, keyword: 'LEGACY', matchType: 'contains', mapping: { categoryId: 'fixed' }, priority: 10, active: true, aggregateVersion: 1 }));
  await writeFirestoreFixture(request, `households/${actor.householdId}/merchantRules/legacy-disabled`, firestoreFields({ householdId: actor.householdId, keyword: '중지 CAFE', matchType: 'exact', mapping: { categoryId: 'food' }, active: false, aggregateVersion: 1 }));
  // 이관 후 보존한 구 문서는 live 설정의 원본이 아닙니다.
  await writeFirestoreFixture(request, 'merchant_rules/stale-only', firestoreFields({ householdId: actor.householdId, merchantKeyword: '중지 CAFE', exactMatch: true, category: 'food', isActive: true }));
  // 최초 capture 이전에 실제 저장 projection을 무효화합니다. warm cache를
  // 테스트 전용 API로 지우거나 Query/매칭 결과를 대체하지 않습니다.
  await writeFirestoreFixture(request, `households/${actor.householdId}/runtimeProjections/payment-capture-configuration-v1`, firestoreFields({ householdId: actor.householdId, schemaVersion: 0 }));
  const exact = await submitRaw(request, actor, rawNotification({ merchant: 'legacy cafe', amount: 3100 }));
  expect(exact.transactionResult.quickEditSnapshot).toMatchObject({ categoryId: 'food', merchant: 'legacy cafe' });
  const contains = await submitRaw(request, actor, rawNotification({ merchant: 'NEW LEGACY CAFE', amount: 3200 }));
  expect(contains.transactionResult.quickEditSnapshot.categoryId).toBe('fixed');
  const noMatch = await submitRaw(request, actor, rawNotification({ merchant: '중지 CAFE', amount: 3300 }));
  expect(noMatch.transactionResult.quickEditSnapshot.categoryId).toBe('etc');
  const legacy = await records(request, 'merchant_rules');
  expect(legacy.every(row => row.matchType === undefined && row.mapping === undefined)).toBe(true);
  const projection = (await records(request, `households/${actor.householdId}/runtimeProjections`)).find(row => row.id === 'payment-capture-configuration-v1')!;
  expect(projection.merchantRules).toEqual(expect.arrayContaining([
    expect.objectContaining({ ruleId: 'legacy-exact', matchType: 'exact', mapping: { categoryId: 'food' } }),
    expect.objectContaining({ ruleId: 'legacy-contains', matchType: 'contains', mapping: { categoryId: 'fixed' } }),
    expect.objectContaining({ ruleId: 'legacy-disabled', matchType: 'exact', active: false, mapping: { categoryId: 'food' } }),
  ]));
});
