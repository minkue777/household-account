import { devices, expect, test, type Page } from '@playwright/test';
import { createHouseholdThroughUi, executeHouseholdCommand, observeIndexedDbOpens, resetTestAccount } from './emulator';
import { addExpenseThroughUi, seoulDate } from './finance-helpers';

test.beforeEach(resetTestAccount);

test('[LED-001] 월 이동 중 달력 조명과 포커스는 유지하고 날짜 선택과 금액은 새 달에 맞춘다', async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 820 });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await createHouseholdThroughUi(page);
  await addExpenseThroughUi(page, request, { merchant: '월 이동 확인', amount: 17500, date: seoulDate() });
  const day = (offset: number) => page.getByTestId(`calendar-day-${seoulDate(offset)}`);
  const amount = page.locator('.balance-card-glass').first().locator('.balance-amount');
  await expect(amount).toHaveText('17,500원');
  await day(0).click();
  const add = page.getByRole('button', { name: '지출 추가', exact: true });
  await expect(add).toBeVisible();

  const light = page.locator('.winter-glow').first();
  const animation = await light.evaluateHandle(node => node.getAnimations()[0]);
  expect(await animation.evaluate(value => value?.playState)).toBe('running');
  for (const [name, offset] of [['이전 달', -1], ['다음 달', 0]] as const) {
    const button = page.getByRole('button', { name, exact: true });
    await button.press('Enter');
    await expect(day(offset)).toBeVisible();
    await expect(page.locator('.calendar-glass')).toHaveAttribute('aria-busy', 'false');
    await expect(amount).toHaveText(offset === 0 ? '17,500원' : '0원');
    await expect(add).toHaveCount(0);
    expect(await light.evaluate((node, before) => node.getAnimations().includes(before), animation)).toBe(true);
    await expect(button).toBeFocused();
  }
  await animation.dispose();
});

test('[LED-001] 밤하늘 그림을 받지 못해도 첫 홈의 흰 제목 뒤는 어둡게 유지된다', async ({ page }) => {
  let blocked = false;
  await page.route('**/winter/night.svg', route => {
    blocked = true;
    return route.abort();
  });
  await createHouseholdThroughUi(page);
  const title = await page.locator('header h1').screenshot({ scale: 'css' });
  expect(blocked).toBe(true);

  // 흰 글자와 눈송이를 제외한 제목 영역의 실제 밝기를 확인합니다.
  const darkRatio = await page.evaluate(async png => {
    const image = new Image();
    image.src = 'data:image/png;base64,' + png;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext('2d')!;
    context.drawImage(image, 0, 0);
    const pixels = context.getImageData(0, 0, image.width, image.height).data;
    let dark = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i] + pixels[i + 1] + pixels[i + 2] < 3 * 140) dark++;
    }
    return dark / (image.width * image.height);
  }, title.toString('base64'));
  expect(darkRatio).toBeGreaterThan(0.7);
});

// 최종 화면만 기다리면 한 프레임 나타났다가 사라진 시작 화면을 놓칩니다.
async function observeReturn(page: Page) {
  const observation = await page.evaluateHandle(() => {
    const startupPaths: string[] = [];
    let loading = false;
    let firstAmount: string | undefined;
    const observer = new MutationObserver(records => {
      for (const record of records) for (const node of Array.from(record.addedNodes)) {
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
        payload: { leftCard: 'yearlySpent', rightCard: 'monthlyRemainingBudget', expectedVersion: 0 },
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
  await header.getByRole('link', { name: '설정', exact: true }).click();
  await expect(header.getByRole('heading', { name: '설정', exact: true })).toBeVisible();
  await page.goBack();
  await expect(page.locator('.calendar-glass')).toHaveAttribute('aria-busy', 'false');
  expect((await finish()).startupPaths).toEqual([]);
});

test.describe('iPhone 홈 화면 앱', () => {
  test.use({ userAgent: devices['iPhone 13'].userAgent });

  test('[LED-001] 설정 이동 요청이 실패해 새 문서를 열어도 시작 그림과 점이 다시 보이지 않는다', async ({ page }) => {
    await observeIndexedDbOpens(page, true);
    // 설정을 미리 읽는 경우도 포함해 내부 이동 요청만 실패시키고 실제 HTML은 그대로 받습니다.
    let interrupted = false;
    await page.route(url => url.pathname === '/settings' && url.searchParams.has('_rsc'), route => {
      interrupted = true;
      return route.abort();
    });
    await createHouseholdThroughUi(page);

    // 기존 홈에는 설치하지 않고 이후 새 문서의 첫 프레임부터 관찰합니다.
    await page.addInitScript(() => {
      const observation = { continuation: false, visible: false };
      Object.assign(window, { settingsStartup: observation });
      const observe = () => {
        observation.continuation ||= !!document.querySelector('[data-startup-mode="continuation"]');
        observation.visible ||= Array.from(document.querySelectorAll('.startup-brand, .startup-dots'))
          .some(element => element.getClientRects().length > 0 && getComputedStyle(element).visibility === 'visible');
        if (!document.querySelector('header h1')) requestAnimationFrame(observe);
      };
      requestAnimationFrame(observe);
    });
    await Promise.all([
      page.waitForRequest(request => request.isNavigationRequest() && new URL(request.url()).pathname === '/settings'),
      page.getByRole('link', { name: '설정', exact: true }).click(),
    ]);
    await expect(page.getByRole('heading', { name: '설정', exact: true })).toBeVisible();
    expect(interrupted).toBe(true);
    expect(await page.evaluate(() => Reflect.get(window, 'settingsStartup'))).toEqual({ continuation: true, visible: false });
  });
});

test('[LED-001][AND-012] 첫 카테고리 상세는 코드가 도착하면 별도 타이머를 기다리지 않고 열린다', async ({ page, request }) => {
  await page.clock.install();
  await createHouseholdThroughUi(page);
  await addExpenseThroughUi(page, request, { merchant: '첫 상세 확인', amount: 12300, category: '기타' });
  const category = page.locator('.ledger-category-card').getByRole('button', { name: /^기타/ });
  await expect(category).toContainText('12,300원');
  await category.scrollIntoViewIfNeeded();

  // 네트워크와 실제 렌더링은 그대로 두고 클릭 이후의 대기 타이머만 멈춘다.
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000));
  try {
    await category.click();
    const detail = page.getByRole('dialog', { name: '기타', exact: true });
    await expect(detail.getByRole('button', { name: /첫 상세 확인.*12,300원/ })).toBeVisible();
  } finally {
    await page.clock.resume();
  }
});
