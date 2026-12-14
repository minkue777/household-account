import { expect, test } from '@playwright/test';
import { createHouseholdThroughUi, resetTestAccount } from './emulator';
import { documents, modal, runScheduled } from './portfolio-helpers';

test('[AST-001][GOLD-001][GOLD-002] 모바일에서 처음 입력한 실물 금 수량은 실제 저장·재접속·후속 시세 갱신까지 보존된다', async ({ page, request }, testInfo) => {
  await resetTestAccount();
  await page.setViewportSize({ width: 390, height: 844 });
  const scope = await createHouseholdThroughUi(page);
  // 등록 화면의 시세 조회만 고정합니다. 생성 Command·권한·Firestore·재조회와
  // 후속 Scheduler의 평가 계산은 실제 실행 경로를 사용합니다.
  let quoteReads = 0;
  await page.route('**/executeHouseholdQuery', async route => {
    const body = route.request().postDataJSON()?.data;
    if (body?.query !== 'portfolio.get-instrument-quote.v1') return route.continue();
    expect(body.payload).toMatchObject({ market: 'PHYSICAL_GOLD', code: 'KRX-GOLD-SPOT', instrumentType: 'gold' });
    quoteReads += 1;
    await route.fulfill({ json: { result: {
      contractVersion: 'household-query-response.v1', queryId: body.queryId,
      result: { kind: 'succeeded', value: {
        instrument: body.payload, priceInWon: 517_123.6,
        observedAt: new Date().toISOString(), provider: 'e2e-gold-quote',
      } },
    } } });
  });
  await page.goto('/assets');
  await expect(page.getByText('등록된 자산이 없습니다.', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '추가', exact: true }).click();
  const add = modal(page, '자산 추가');
  await add.getByRole('button', { name: '금', exact: true }).click();
  await add.getByPlaceholder('예: KRX 금현물, 금통장').fill('돌반지');
  await add.getByRole('button', { name: '가구', exact: true }).click();
  await expect(add.getByText('현재 금액', { exact: true })).toHaveCount(0);
  await expect(add.getByRole('button', { name: '추가', exact: true })).toBeDisabled();
  await add.getByLabel('보유량 (돈)').fill('2.5');
  await add.getByPlaceholder('메모 입력').fill('돌 선물');
  await expect(add.getByLabel('평가 금액')).toHaveText('1,292,809원');
  await expect(add.getByText(/1돈\s*=/)).toHaveCount(0);
  await add.getByLabel('보유량 (돈)').scrollIntoViewIfNeeded();
  await expect(add.getByLabel('보유량 (돈)')).toBeInViewport();
  await expect(add.getByRole('button', { name: '추가', exact: true })).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath('physical-gold-add.png') });
  const saved = page.waitForResponse(response => response.url().endsWith('/executeHouseholdCommand')
    && response.request().method() === 'POST'
    && response.request().postDataJSON()?.data?.command === 'portfolio.create-asset.v1');
  await add.getByRole('button', { name: '추가', exact: true }).click();
  expect((await (await saved).json()).result.result.kind).toBe('succeeded');
  const assets = await documents(request, `households/${scope.householdId}/assets`);
  expect(assets).toHaveLength(1);
  const gold = assets[0];
  expect(gold).toMatchObject({ name: '돌반지', type: 'gold', subType: 'physical', quantity: 2.5,
    currentBalance: 1_292_809, memo: '돌 선물', ownerRef: { kind: 'household' }, lifecycleState: 'active' });
  expect(quoteReads).toBe(1);
  await page.reload();
  const card = page.locator('[data-asset-id]').filter({ hasText: '돌반지' });
  await expect(card).toContainText('2.5돈');
  await expect(card).toContainText('1,292,809');
  await card.click();
  const edit = modal(page, '자산 수정');
  await expect(edit.getByLabel('보유량 (돈)')).toHaveValue('2.5');
  await expect(edit.getByRole('status', { name: '평가 금액' })).toHaveText('1,292,809원');
  await expect(edit.getByText(/1돈\s*=/)).toHaveCount(0);
  await expect(edit.getByPlaceholder('메모 입력')).toHaveValue('돌 선물');
  await page.screenshot({ path: testInfo.outputPath('physical-gold-edit.png') });
  // 실제 공급자 HTTP 응답만 대체해 1돈 = 3.75g 단위의 후속 평가도 검증합니다.
  const urls = await runScheduled('assetValuationDaily', new Date().toISOString(), [{
    urlIncludes: '/marketindex/metals/M04020000',
    body: '<strong>국내 금</strong><strong>100,000<span>원/g</span></strong>',
    headers: { 'content-type': 'text/html' },
  }]);
  expect(urls.some(url => url.includes('/marketindex/metals/M04020000'))).toBe(true);
  expect((await documents(request, `households/${scope.householdId}/assets`)).find(asset => asset.id === gold.id))
    .toMatchObject({ quantity: 2.5, currentBalance: 937_500 });
});
