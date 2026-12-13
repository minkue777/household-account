import { expect, test, type Page } from '@playwright/test';
import { createHouseholdThroughUi, executeHouseholdCommand, resetTestAccount } from './emulator';
import { addExpenseThroughUi } from './finance-helpers';

test.beforeEach(resetTestAccount);

// 최종 화면만 기다리면 한 프레임 나타났다가 사라진 시작 화면을 놓칩니다.
async function observeReturn(page: Page) {
  const observation = await page.evaluateHandle(() => {
    const startupPaths: string[] = [];
    let loading = false;
    let firstAmount: string | undefined;
    const observer = new MutationObserver(records => {
      for (const record of records) for (const node of record.addedNodes) {
        if (!(node instanceof Element)) continue;
        const contains = (selector: string) => node.matches(selector) || node.querySelector(selector);
        if (contains('[data-startup-screen]')) startupPaths.push(location.pathname);
        if (contains('[role="status"][aria-busy="true"]')) loading = true;
      }
      firstAmount ??= document.querySelector('.balance-card-glass :is(.balance-amount, .balance-status)')?.textContent?.trim();
    });
    observer.observe(document.body, { childList: true, subtree: true });
    return () => { observer.disconnect(); return { startupPaths, loading, firstAmount }; };
  });
  return async () => {
    const result = await observation.evaluate(finish => finish());
    await observation.dispose();
    return result;
  };
}

test('[LED-001] 자산에서 곰돌이 또는 뒤로가기로 돌아올 때 시작 화면 없이 지출 금액을 바로 표시한다', async ({ page, request }) => {
  const scope = await createHouseholdThroughUi(page);
  await addExpenseThroughUi(page, request, { merchant: '지출 복귀 확인', amount: 17_500 });
  const firstCard = page.locator('.balance-card-glass').first();
  for (const yearly of [false, true]) {
    if (yearly) {
      await executeHouseholdCommand(request, {
        ...scope, command: 'home.update-summary-preferences.v1', commandId: 'e2e-return-yearly',
        payload: { leftCard: 'yearlySpent', rightCard: 'localCurrencyBalance', expectedVersion: 0 },
      });
    }
    const label = yearly ? '년 지출' : '월 지출';
    await expect(firstCard).toContainText(label);
    await expect(firstCard.locator('.balance-amount')).toHaveText('17,500원');
    await page.getByRole('link', { name: '자산으로 이동' }).click();
    const home = page.getByRole('link', { name: '홈으로 이동' });
    await expect(home).toBeVisible();
    const finish = await observeReturn(page);
    if (yearly) await page.goBack();
    else await home.click();
    await expect(page).toHaveURL('/');
    await expect(firstCard).toContainText(label);
    await expect(firstCard.locator('.balance-amount')).toHaveText('17,500원');
    expect.soft(await finish(), label).toEqual({ startupPaths: [], loading: false, firstAmount: '17,500원' });
  }
});

test('[LED-001] 지출·수입·설정·통계 내부 이동에는 앱 시작 그림이 다시 나오지 않는다', async ({ page }) => {
  await createHouseholdThroughUi(page);
  const header = page.locator('header');
  await expect(header.getByRole('link', { name: '자산으로 이동' })).toBeVisible();
  const finish = await observeReturn(page);
  await header.locator('a[href="/income"]').click();
  await expect(page.getByRole('button', { name: /년 수입/ })).toBeVisible();
  await header.locator('a[href="/"]').click();
  for (const name of ['설정', '통계']) {
    await header.getByRole('link', { name, exact: true }).click();
    await header.getByRole('link', { name: '홈으로 돌아가기' }).click();
    await expect(header.getByRole('link', { name: '자산으로 이동' })).toBeVisible();
  }
  expect((await finish()).startupPaths).toEqual([]);
});
