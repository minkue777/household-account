import { expect, test } from '@playwright/test';
import { commitFixture, createHouseholdThroughUi, executeHouseholdCommand, resetTestAccount } from './emulator';
import { documents } from './portfolio-helpers';
import { observeFirestoreListenResponses } from './firestore-listen-observation';
import { addExpenseThroughUi, expectInsideViewport, seoulDate } from './finance-helpers';

test.beforeEach(async () => { await resetTestAccount(); });

test('[T-HOME-002][T-HOME-003][HOME-001][HOME-003][HOME-004] 기본 홈 카드와 실제 설정 Command·version 충돌·동일 카드 거절을 검증한다', async ({ page, request }, testInfo) => {
  const responseObservation = await observeFirestoreListenResponses(page);
  // 테스트 빌드의 SDK callback → 공유 구독 → React 경계만 관측합니다.
  // 가구·사용자 식별자와 문서 원문은 제품 probe가 출력하지 않습니다.
  const clientReads: Record<string, unknown>[] = [];
  let clientReadsTruncated = false;
  page.on('console', entry => {
    const prefix = 'home-preferences-read ';
    if (!entry.text().startsWith(prefix)) return;
    if (clientReads.length >= 500) { clientReadsTruncated = true; return; }
    clientReads.push(JSON.parse(entry.text().slice(prefix.length)));
  });
  // 열린 Listen 응답은 Playwright trace에 본문이 남지 않습니다. 허용된 응답 필드와
  // 전송 수명을 함께 관측하며 요청 내용·인증값은 기록하지 않습니다.
  const listens: { startedAt: number; method: string; acknowledgedMessageId: string | null; status?: number; finishedAt?: number; error?: string }[] = [];
  const listeningRequests = new Map<import('@playwright/test').Request, typeof listens[number]>();
  page.on('request', value => {
    const url = new URL(value.url());
    if (!url.pathname.endsWith('/google.firestore.v1.Firestore/Listen/channel')) return;
    const entry = { startedAt: Date.now(), method: value.method(), acknowledgedMessageId: url.searchParams.get('AID') };
    listens.push(entry);
    listeningRequests.set(value, entry);
  });
  page.on('response', value => {
    const entry = listeningRequests.get(value.request());
    if (entry) entry.status = value.status();
  });
  page.on('requestfinished', value => {
    const entry = listeningRequests.get(value);
    if (entry) entry.finishedAt = Date.now();
  });
  page.on('requestfailed', value => {
    const entry = listeningRequests.get(value);
    if (entry) entry.error = value.failure()?.errorText;
  });
  const scope = await createHouseholdThroughUi(page);
  await expect(page.locator('.balance-card-glass')).toHaveCount(2);
  await expect(page.locator('.balance-card-glass').first()).toContainText('월 지출');
  await expect(page.locator('.balance-card-glass').nth(1)).toContainText('월 잔여 예산');
  const save = { ...scope, command: 'home.update-summary-preferences.v1', payload: { leftCard: 'yearlySpent', rightCard: 'monthlyRemainingBudget', expectedVersion: 0 }, commandId: 'e2e-home-config' };
  await executeHouseholdCommand(request, save);
  const stored = await documents(request, `households/${scope.householdId}/homePreferences`);
  expect(stored).toEqual([expect.objectContaining({
    id: 'home', left: 'YEARLY_EXPENSE', right: 'MONTHLY_REMAINING_BUDGET', aggregateVersion: 1,
  })]);
  try {
    await expect(page.locator('.balance-card-glass').first()).toContainText('년 지출');
    await expect(page.locator('.balance-card-glass').nth(1)).toContainText('월 잔여 예산');
    expect(listens.length, '실제 Firestore Listen 전송을 진단 기록에 보존한다').toBeGreaterThan(0);
    await expect.poll(async () => (await responseObservation.read())?.entries ?? [], {
      message: '실제 Listen 응답에서 저장된 홈 설정 문서가 전달되는지 확인합니다.', timeout: 30_000,
    }).toContainEqual(expect.objectContaining({
      kind: 'documentChange', householdId: scope.householdId,
      left: 'YEARLY_EXPENSE', right: 'MONTHLY_REMAINING_BUDGET', aggregateVersion: 1,
      updateTime: expect.any(String),
    }));
    expect(await responseObservation.read()).toMatchObject({
      parseErrors: 0, truncated: false,
      entries: expect.arrayContaining([expect.objectContaining({ kind: 'targetChange', readTime: expect.any(String) })]),
    });
    for (const [stage, flags] of [
      ['snapshot', { current: true, fromCache: false }], ['publish', { current: true }],
      ['hook', { active: true }], ['render', { ready: true }],
    ] as const) {
      expect(clientReads, `${stage} 경계까지 version 1이 도달해야 합니다.`)
        .toContainEqual(expect.objectContaining({ stage, version: 1, ...flags }));
    }
    expect(clientReadsTruncated).toBe(false);
    await testInfo.attach('home-preferences-listen-responses', {
      body: JSON.stringify({ responses: await responseObservation.read(), clientReads, clientReadsTruncated }), contentType: 'application/json',
    });
  } catch (error) {
    await testInfo.attach('home-preferences-live-read', {
      body: JSON.stringify({
        stored: stored.map(({ left, right, aggregateVersion }) => ({ left, right, aggregateVersion })),
        cards: await page.locator('.balance-card-glass').allTextContents(),
        listens,
        responses: await responseObservation.read(),
        clientReads, clientReadsTruncated,
      }), contentType: 'application/json',
    });
    throw error;
  } finally {
    await responseObservation.stop();
  }
  await executeHouseholdCommand(request, save);
  expect(await documents(request, `households/${scope.householdId}/homePreferences`)).toEqual(stored);
  await expect(executeHouseholdCommand(request, { ...scope, command: save.command, payload: { leftCard: 'monthlySpent', rightCard: 'monthlyRemainingBudget', expectedVersion: 0 } })).rejects.toThrow('HOME_CONFIGURATION_VERSION_MISMATCH');
  await expect(executeHouseholdCommand(request, { ...scope, command: save.command, payload: { leftCard: 'monthlySpent', rightCard: 'monthlySpent', expectedVersion: 1 } })).rejects.toThrow();
  for (const leftCard of ['localCurrencyBalance', 'toString', 'constructor', '__proto__']) {
    await expect(executeHouseholdCommand(request, {
      ...scope, command: save.command, payload: { leftCard, rightCard: 'monthlySpent', expectedVersion: 1 },
    })).rejects.toThrow('UNSUPPORTED_HOME_CARD_TYPE');
  }
  expect(await documents(request, `households/${scope.householdId}/homePreferences`)).toEqual(stored);
  await page.reload();
  await expect(page.locator('.balance-card-glass').first()).toContainText('년 지출');
  await expect(page.locator('.balance-card-glass').nth(1)).toContainText('월 잔여 예산');
  await page.goto('/settings');
  await expect(page.getByRole('button', { name: /홈 카드 구성/ })).toHaveCount(0);
});

test('[T-HOME-002][HOME-004] 이전·다음 달 조회가 끝나기 전에도 다른 기기의 카드 변경을 반영한다', async ({ page, request }) => {
  const months = [seoulDate(-1, 1), seoulDate(1, 1)];
  const pending = new Set<string>();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/documents/households/*:runQuery*', async route => {
    const body = route.request().postData() ?? '';
    const month = months.find(date => body.includes(date));
    if (!month || !body.includes('ledgerTransactions')) return route.continue();
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    pending.add(month);
    await gate;
    await route.fulfill({ response });
  });
  const cards = page.locator('.balance-card-glass');
  try {
    const scope = await createHouseholdThroughUi(page);
    await expect(cards.first()).toContainText('월 지출');
    await expect.poll(() => Array.from(pending).sort()).toEqual(months);
    await executeHouseholdCommand(request, {
      ...scope, command: 'home.update-summary-preferences.v1', commandId: 'e2e-home-during-prefetch',
      payload: { leftCard: 'yearlySpent', rightCard: 'monthlyRemainingBudget', expectedVersion: 0 },
    });
    await expect(cards.first()).toContainText('년 지출');
    await expect(cards.nth(1)).toContainText('월 잔여 예산');
  } finally {
    release();
    await page.unrouteAll({ behavior: 'wait' });
  }
  await expect(cards.first()).toContainText('년 지출');
  await expect(cards.nth(1)).toContainText('월 잔여 예산');
});

test('모바일 크리스마스 헤더에서 제목으로 지출·수입을 전환하고 마스코트로 자산과 홈을 오간다', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await createHouseholdThroughUi(page, '별빛가족네');
  const header = page.locator('header');
  const title = header.getByRole('link', { name: /별빛가족네/ });
  const checkHeader = async (path: string, section: string) => {
    await expect(page).toHaveURL(path);
    await expect(header.getByRole('heading', { name: `별빛가족네 ${section}`, exact: true })).toBeVisible();
    const mascot = header.getByRole('img', { name: path === '/assets' ? '홈으로 이동' : '자산으로 이동' });
    await expect(mascot).toBeVisible();
    await expect.poll(() => mascot.evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    for (const control of await header.locator('a, button').all()) await expectInsideViewport(control);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    return mascot.evaluate(async img => {
      await document.fonts.ready;
      const { x, y, width, height } = img.getBoundingClientRect();
      const parent = img.closest('header')!.getBoundingClientRect();
      return { left: x - parent.x, top: y - parent.y, width, height };
    });
  };

  const expenseMascot = await checkHeader('/', '지출');
  const winterMotion = () => page.evaluate(() => {
    const running = (selector: string) => document.querySelector(selector)?.getAnimations({ subtree: true })
      .some(animation => animation.playState === 'running');
    return { snow: running('.winter-snow'), lights: running('.winter-lights') };
  });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect.poll(winterMotion).toEqual({ snow: false, lights: false });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expect.poll(winterMotion).toEqual({ snow: true, lights: true });

  await expect(header.getByRole('link', { name: '설정' })).toHaveAttribute('href', '/settings');
  await expect(header.getByRole('link', { name: '통계' })).toHaveAttribute('href', '/stats');
  await header.getByRole('button', { name: '검색' }).click();
  await expect(page.getByPlaceholder(/지출처명/)).toBeVisible();
  await page.getByRole('button', { name: '닫기', exact: true }).click();
  await title.click();
  expect(await checkHeader('/income', '수입')).toEqual(expenseMascot);
  for (const period of ['월 수입', '년 수입']) {
    const card = page.getByRole('button', { name: new RegExp(period) });
    await expectInsideViewport(card);
    await card.click();
    await expect(page.getByRole('heading', { name: new RegExp(period + ' 내역') })).toBeVisible();
    await page.getByRole('button', { name: '닫기', exact: true }).click();
  }
  await title.click();
  await checkHeader('/', '지출');
  await header.getByRole('link', { name: '자산으로 이동' }).click();
  await checkHeader('/assets', '자산');
  await expect(header.getByRole('link', { name: '자산 통계' })).toHaveAttribute('href', '/assets/stats');
  await header.getByRole('link', { name: '홈으로 이동' }).click();
  await checkHeader('/', '지출');
});

test('모바일 크리스마스 통계에서 기간을 선택하고 지출 홈과 자산으로 각각 돌아간다', async ({ page, request }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const scope = await createHouseholdThroughUi(page);
  const accountName = '우리 가족 장기 주택 마련 정기예금';
  await executeHouseholdCommand(request, {
    ...scope, command: 'portfolio.create-asset.v1', payload: { asset: {
      name: accountName, type: 'savings', owner: '가구', ownerRef: { kind: 'household' }, currency: 'KRW',
      currentBalance: 1_252_032_000, isActive: true, order: 1,
    } },
  });
  await addExpenseThroughUi(page, request, { merchant: '이사 비용', amount: 12_345_678 });
  const monthlyCard = page.locator('.balance-card-glass').filter({ hasText: '월 지출' });
  const monthlyAmount = monthlyCard.locator('.balance-amount');
  await expect(monthlyAmount).toHaveText('12,345,678원');
  await expectInsideViewport(monthlyAmount);
  const decoration = await monthlyCard.evaluate(card => {
    const art = getComputedStyle(card, '::after');
    return { image: art.backgroundImage, width: parseFloat(art.width) };
  });
  expect(decoration.image).toContain('snowman.svg');
  expect(decoration.width).toBeGreaterThan(0);
  expect(await monthlyAmount.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  const header = page.locator('header');
  const assetAmount = /^1,252,032,000\s*원$/;
  for (const assets of [false, true]) {
    if (assets) await header.getByRole('link', { name: '자산으로 이동' }).click();
    await header.getByRole('link', { name: assets ? '자산 통계' : '통계', exact: true }).click();
    await expect(page).toHaveURL(assets ? '/assets/stats' : '/stats');
    await expectInsideViewport(header.getByRole('heading', { name: assets ? '자산 통계' : '지출 통계' }));
    const back = header.getByRole('link', { name: assets ? '자산으로 돌아가기' : '홈으로 돌아가기' });
    await expectInsideViewport(back);
    const period = page.getByRole('button', { name: '6개월', exact: true });
    await expectInsideViewport(period);
    await period.click();
    await expect(period).toHaveAttribute('aria-pressed', 'true');
    const total = assets ? page.getByText(assetAmount) : page.getByLabel('총 지출', { exact: true });
    await expect(total).toHaveText(assets ? assetAmount : '12,345,678원');
    await expectInsideViewport(total);
    expect(await total.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    if (!assets) {
      await page.getByRole('button', { name: '직접 선택' }).click();
      for (const label of ['시작 월', '종료 월']) await expectInsideViewport(page.getByLabel(label));
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await back.click();
    await expect(page).toHaveURL(assets ? '/assets' : '/');
  }
  await expect(page.getByRole('heading', { name: '보유 현황' })).toBeVisible();
  await expectInsideViewport(page.getByText(assetAmount).first());
  const account = page.getByRole('button').filter({ hasText: accountName });
  const amount = account.getByText(assetAmount);
  await expectInsideViewport(amount);
  const labelBox = (await account.getByText(accountName, { exact: true }).boundingBox())!;
  const amountBox = (await amount.boundingBox())!;
  expect(labelBox.width).toBeGreaterThan(0);
  expect(labelBox.x + labelBox.width <= amountBox.x || labelBox.y + labelBox.height <= amountBox.y).toBe(true);
  await account.click();
  await expect(page.getByRole('heading', { name: '자산 수정', exact: true })).toBeVisible();
  await expect(page.getByLabel('자산명', { exact: true })).toHaveValue(accountName);
  await expect(page.getByLabel(/현재 잔액/)).toHaveValue('1,252,032,000');
  await expectInsideViewport(page.getByRole('button', { name: '저장', exact: true }));
  await page.getByRole('button', { name: '닫기', exact: true }).click();
  await expect(page.getByRole('heading', { name: '자산 수정', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '추가', exact: true }).click();
  await expect(page.getByRole('heading', { name: '자산 추가', exact: true })).toBeVisible();
});

test('[T-HOME-004][HOME-002] 구형 잔액 카드가 월 지출로 바뀌고 긴 금액도 원 단위까지 한 줄에 보인다', async ({ page, request }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const { householdId } = await createHouseholdThroughUi(page);
  await addExpenseThroughUi(page, request, { merchant: '전세금', amount: 123_456_789 });
  await commitFixture(request, [
    {
      path: `households/${householdId}/homePreferences/home`,
      value: { left: 'LOCAL_CURRENCY_BALANCE', right: 'MONTHLY_REMAINING_BUDGET', selectedLocalCurrencyType: 'gyeonggi', aggregateVersion: 1 },
    },
  ]);
  await page.reload();
  const card = page.locator('.balance-card-glass').first();
  await expect(card).toContainText('월 지출');
  await expect(page.locator('.balance-card-glass').nth(1)).toContainText('월 잔여 예산');
  await expect(page.getByText('지역화폐 잔액')).toHaveCount(0);
  const amount = card.getByText('123,456,789원', { exact: true });
  await expect(amount).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await expectInsideViewport(card);
  const fits = await amount.evaluate(node => {
    const rect = node.getBoundingClientRect();
    const bounds = node.closest('.balance-card-glass')!.getBoundingClientRect();
    return node.scrollWidth <= node.clientWidth && rect.left >= bounds.left && rect.right <= bounds.right
      && rect.height < 2 * parseFloat(getComputedStyle(node).lineHeight);
  });
  expect(fits).toBe(true);
});

test('모바일 크리스마스 달력에서 월을 옮기고 말일을 선택하면 지출·수입 추가 창에 해당 날짜가 열린다', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await createHouseholdThroughUi(page);
  const lastDay = seoulDate(0, 0);
  for (const section of ['지출', '수입']) {
    if (section === '수입') await page.goto('/income');
    await page.getByRole('button', { name: /^\d{4}년 \d+월$/ }).click();
    await page.getByRole('button', { name: '오늘로 이동' }).click();
    await page.getByRole('button', { name: '이전 달' }).click();
    await page.getByTestId(`calendar-day-${lastDay}`).click();
    const add = page.getByRole('button', { name: `${section} 추가`, exact: true });
    await expectInsideViewport(add);
    await add.click();
    const dialog = page.getByRole('dialog', { name: `${section} 추가`, exact: true });
    await expect(dialog.locator('input[type="date"]')).toHaveValue(lastDay);
    await dialog.getByRole('button', { name: '취소', exact: true }).click();
    await page.getByRole('button', { name: '다음 달' }).click();
    await expect(page.getByTestId(`calendar-day-${seoulDate(0, 1)}`)).toBeVisible();
    await expect(add).toHaveCount(0);
  }
});

test('[T-THEME-001][THEME-001] 설정에 테마 메뉴가 없으며 기기에 저장한 배경은 복원된다', async ({ page }) => {
  await createHouseholdThroughUi(page);
  await page.goto('/settings');
  const restoredBackground = async (key: string) => {
    await page.evaluate(value => localStorage.setItem('app-theme', value), key);
    await page.reload();
    await expect(page.getByRole('heading', { name: '설정', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /^테마/ })).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue('--theme-background'))).not.toBe('');
    expect(await page.evaluate(() => localStorage.getItem('app-theme'))).toBe(key);
    return page.evaluate(() => getComputedStyle(document.body).backgroundImage);
  };
  const fallback = await restoredBackground('default');
  const backgrounds = new Set([fallback]);
  for (const key of ['warm', 'forest', 'ocean', 'mono']) {
    backgrounds.add(await restoredBackground(key));
  }
  expect(backgrounds.size).toBe(5);
  expect(await restoredBackground('unsupported-theme')).toBe(fallback);
});
