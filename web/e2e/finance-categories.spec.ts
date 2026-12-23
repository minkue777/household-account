import { devices, expect, test } from '@playwright/test';
import { commitFixture, executeHouseholdCommand, firestoreFields, readFirestoreCollection, resetTestAccount, signInTestAccount, writeFirestoreFixture } from './emulator';
import { addCategoryThroughUi, addExpenseThroughUi, createFinanceHousehold, documentId, dragCategoryByTouch, expectInsideViewport, expectStoredCategoryOrder, findExpense, integerField, openAddTransaction, openCategorySettings, openExpenseEdit, readStoredCategories, seoulDate, textField, waitForExpense } from './finance-helpers';

test.beforeEach(async () => { await resetTestAccount(); });

function singleColor(stored: string) {
  const channels = [1, 3, 5].map(start => parseInt(stored.slice(start, start + 2), 16));
  const rgb = `rgb(${channels.join(', ')})`;
  return { stored, badge: rgb, dot: rgb };
}

// 화면의 두 색과 직접 선택한 저장 코드를 각각 검증합니다. 구버전과 공유하는 저장 코드는 그대로입니다.
const categoryColors = {
  '초록': { badge: 'rgb(0, 138, 0)', dot: 'rgb(74, 222, 128)', stored: '#4ADE80' },
  '청록': { badge: 'rgb(0, 133, 119)', dot: 'rgb(22, 186, 202)', stored: '#2DD4BF' },
  '짙은 청록': { badge: 'rgb(0, 92, 104)', dot: 'rgb(6, 107, 128)', stored: '#34D399' },
  '하늘': { badge: 'rgb(0, 120, 213)', dot: 'rgb(96, 165, 250)', stored: '#60A5FA' },
  '네이비': { badge: 'rgb(0, 77, 171)', dot: 'rgb(0, 77, 171)', stored: '#384E92' },
  '보라': { badge: 'rgb(114, 91, 255)', dot: 'rgb(179, 136, 254)', stored: '#6033BA' },
  '자수정': { badge: 'rgb(162, 87, 192)', dot: 'rgb(162, 87, 192)', stored: '#9156C3' },
  '분홍': { badge: 'rgb(222, 0, 167)', dot: 'rgb(244, 114, 182)', stored: '#F472B6' },
  '진빨강': { badge: 'rgb(204, 0, 89)', dot: 'rgb(236, 23, 39)', stored: '#DC2626' },
  '산호색': { badge: 'rgb(225, 50, 0)', dot: 'rgb(248, 121, 77)', stored: '#C74C43' },
  '귤색': { badge: 'rgb(169, 59, 0)', dot: 'rgb(169, 59, 0)', stored: '#BE5900' },
  '노랑': { badge: 'rgb(153, 111, 4)', dot: 'rgb(236, 212, 0)', stored: '#A16A00' },
  '올리브': { badge: 'rgb(87, 103, 0)', dot: 'rgb(87, 103, 0)', stored: '#807400' },
  '코코아 브라운': { badge: 'rgb(116, 81, 71)', dot: 'rgb(116, 81, 71)', stored: '#704329' },
  '회색': { badge: 'rgb(123, 115, 137)', dot: 'rgb(156, 163, 175)', stored: '#9CA3AF' },
  '숲': singleColor('#004D0B'),
  '로열블루': singleColor('#0042FF'),
  '남보라': singleColor('#4B00C9'),
  '라벤더': singleColor('#6C4891'),
  '선보라': singleColor('#8800DA'),
  '포도': singleColor('#660078'),
  '자홍': singleColor('#C500F2'),
  '난초색': singleColor('#A00093'),
  '와인': singleColor('#910045'),
  '고동색': singleColor('#682300'),
} as const;

function luminance(rgb: string) {
  expect(rgb).toMatch(/^rgb\(/);
  const [r, g, b] = rgb.match(/\d+/g)!.map(value => Number(value) / 255)
    .map(channel => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(a: string, b: string) {
  const first = luminance(a);
  const second = luminance(b);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

test('[T-CAT-007][CAT-002] 모바일 실제 touch로 연속 순서를 저장하고 취소한 드래그는 저장하지 않는다', async ({ page, browser, request }, testInfo) => {
  const householdId = await createFinanceHousehold(page, request);
  const catalog = (await readFirestoreCollection(request, `households/${householdId}/categoryCatalog`))[0];
  const version = integerField(catalog, 'catalogVersion');
  const mobileContext = await browser.newContext({ ...devices['Pixel 7'], baseURL: new URL(page.url()).origin, locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
  try {
    const mobile = await mobileContext.newPage();
    await mobile.goto('/');
    await mobile.getByRole('button', { name: '테스트 계정으로 로그인' }).click();
    await expect(mobile.locator('.calendar-glass')).toHaveAttribute('aria-busy', 'false');
    const list = await openCategorySettings(mobile);
    const handles = list.getByRole('button', { name: / 순서 이동$/ });
    await expect(handles).toHaveText(['생활', '육아', '고정', '식비', '기타']);
    await mobile.evaluate(() => {
      const events: { type: string; pointerType: string; trusted: boolean }[] = [];
      (window as unknown as { financeTouchEvents: typeof events }).financeTouchEvents = events;
      for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel']) {
        document.addEventListener(type, event => {
          const pointer = event as PointerEvent;
          if ((pointer.target as Element | null)?.closest('[data-category-id]')) events.push({ type, pointerType: pointer.pointerType, trusted: pointer.isTrusted });
        }, true);
      }
    });
    const session = await mobileContext.newCDPSession(mobile);
    const reorderRequests: unknown[] = [];
    mobile.on('request', request => {
      if (request.method() === 'POST' && request.url().endsWith('/executeHouseholdCommand')) {
        const envelope = request.postDataJSON()?.data;
        if (envelope?.command === 'category.reorder.v1') reorderRequests.push(envelope);
      }
    });
    await dragCategoryByTouch(mobile, session, '생활비', '고정비');
    await expect(handles).toHaveText(['육아', '고정', '생활', '식비', '기타']);
    await expectStoredCategoryOrder(request, householdId, ['childcare', 'fixed', 'living', 'food', 'etc'], version + 1);
    await dragCategoryByTouch(mobile, session, '식비', '육아비');
    await expect(handles).toHaveText(['식비', '육아', '고정', '생활', '기타']);
    await expectStoredCategoryOrder(request, householdId, ['food', 'childcare', 'fixed', 'living', 'etc'], version + 2);
    await dragCategoryByTouch(mobile, session, '식비', '고정비', true);
    await expect(handles).toHaveText(['식비', '육아', '고정', '생활', '기타']);
    await expect.poll(() => handles.first().evaluate(button => getComputedStyle(button.closest('[data-category-id]')!).transform)).toBe('none');
    expect(reorderRequests).toHaveLength(2);
    const samples = await mobile.evaluate(() => (window as unknown as { financeTouchEvents: { type: string; pointerType: string; trusted: boolean }[] }).financeTouchEvents);
    expect(samples.filter(event => event.type === 'pointerdown')).toHaveLength(3);
    expect(samples.filter(event => event.type === 'pointerup')).toHaveLength(2);
    expect(samples.filter(event => event.type === 'pointercancel')).toHaveLength(1);
    expect(samples.some(event => event.type === 'pointermove')).toBe(true);
    expect(samples.every(event => event.pointerType === 'touch' && event.trusted)).toBe(true);
    await testInfo.attach('category-native-touch', { body: JSON.stringify(samples), contentType: 'application/json' });
    await mobile.reload();
    await mobile.getByRole('button', { name: /^카테고리\s*5개$/ }).click();
    await expect(handles).toHaveText(['식비', '육아', '고정', '생활', '기타']);
    await expectStoredCategoryOrder(request, householdId, ['food', 'childcare', 'fixed', 'living', 'etc'], version + 2);
  } finally { await mobileContext.close(); }
});

test('[CAT-001][CAT-002] 모바일 25색 선택창은 이름 없이 5열로 보이고 카테고리 이름·색상·예산이 새로고침 뒤 유지된다', async ({ page, request }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const householdId = await createFinanceHousehold(page, request);
  const list = await openCategorySettings(page);
  await expect(list.getByRole('button', { name: / 순서 이동$/ })).toHaveText(['생활', '육아', '고정', '식비', '기타']);
  await expect(list.getByRole('img', { name: '육아비', exact: true })).toHaveCSS('background-color', 'rgb(222, 0, 167)');
  await expect(list.getByRole('img', { name: '식비', exact: true })).toHaveCSS('background-color', 'rgb(153, 111, 4)');
  const settings = await readFirestoreCollection(request, `households/${householdId}/categoryCatalog`);
  expect(textField(settings[0], 'defaultCategoryId')).toBe('etc');
  await page.getByRole('button', { name: '새 카테고리 추가', exact: true }).click();
  await expectInsideViewport(page.getByPlaceholder('카테고리명'));
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.getByRole('button', { name: '카테고리 색상 선택', exact: true }).click();
  const palette = page.getByRole('dialog', { name: '카테고리 색상' }).locator('button[aria-pressed]');
  const names = Object.keys(categoryColors);
  expect(names).toHaveLength(25);
  await expect(palette).toHaveCount(names.length);
  const usedDots = palette.locator('span[aria-hidden]:visible');
  await expect(usedDots).toHaveCount(5);
  const choices = await palette.evaluateAll(buttons => buttons.map(button => ({
    name: button.getAttribute('aria-label')!, badge: getComputedStyle(button).backgroundColor,
    labelText: button.textContent?.trim(), x: button.getBoundingClientRect().left, y: button.getBoundingClientRect().top,
    dot: getComputedStyle(button.querySelector('span[aria-hidden]')!).backgroundColor,
    text: getComputedStyle(button).color, stroke: getComputedStyle(button).webkitTextStrokeWidth,
    shadow: getComputedStyle(button).textShadow,
  })));
  expect(choices.map(choice => choice.name).sort()).toEqual(names.sort());
  expect(new Set(choices.map(choice => choice.x)).size).toBe(5);
  expect(new Set(choices.map(choice => choice.y)).size).toBe(5);
  await expect(palette.locator('svg')).toHaveCount(1);
  await expect(palette.filter({ has: page.locator('svg') })).toHaveAttribute('aria-pressed', 'true');
  expect(new Set(choices.map(choice => choice.badge)).size).toBe(names.length);
  expect(new Set(choices.map(choice => choice.dot)).size).toBe(names.length);
  for (const [name, { badge, dot }] of Object.entries(categoryColors)) {
    const choice = choices.find(choice => choice.name === name)!;
    expect(choice, name).toMatchObject({ badge, dot, labelText: '' });
    const { text, stroke, shadow } = choice;
    expect(text).toBe('rgb(255, 255, 255)');
    expect(stroke).toBe('0px');
    expect(shadow).toBe('none');
    expect(contrastRatio(text, badge), `${name} 흰색 체크와 이름표 글자 대비`).toBeGreaterThanOrEqual(4.5);
  }
  for (let index = 0; index < names.length; index += 1) await expectInsideViewport(palette.nth(index));
  const petrol = page.getByRole('button', { name: '짙은 청록', exact: true });
  await petrol.click();
  const picker = page.getByRole('button', { name: '카테고리 색상 선택', exact: true });
  await expect(picker.getByRole('img')).toHaveCSS('background-color', 'rgb(0, 92, 104)');
  await expect(picker.getByRole('img')).toHaveCSS('color', 'rgb(255, 255, 255)');
  await expect(list.getByRole('img', { name: '생활비', exact: true })).toHaveCSS('background-color', 'rgb(0, 138, 0)');
  await picker.click();
  await expect(petrol).toHaveAttribute('aria-pressed', 'true');
  await expect(petrol.locator('span[aria-hidden]')).toBeHidden();
  const cocoa = page.getByRole('button', { name: '코코아 브라운', exact: true });
  await expect(cocoa.locator('span[aria-hidden]')).toHaveCSS('background-color', 'rgb(116, 81, 71)');
  await expect(cocoa).toHaveCSS('background-color', 'rgb(116, 81, 71)');
  await cocoa.click();
  await page.getByPlaceholder('카테고리명').fill('간식/디저트/커피');
  await page.getByPlaceholder('예산 없음').fill('50000');
  await page.getByRole('button', { name: '추가', exact: true }).click();
  const row = list.locator('[data-category-id]').filter({ hasText: '간식/디저트/커피' });
  await expect(row).toContainText('월 예산: 50,000원');
  const handle = row.getByRole('button', { name: '간식/디저트/커피 순서 이동' });
  await expect(handle).toHaveText('간식');
  const handleBox = await handle.boundingBox();
  expect(Math.min(handleBox!.height, handleBox!.width)).toBeGreaterThanOrEqual(40);
  const addedBadge = handle.getByRole('img', { name: '간식/디저트/커피' });
  await expect(addedBadge).toBeVisible();
  await expect(addedBadge).toHaveCSS('background-color', 'rgb(116, 81, 71)');
  const badges = list.getByRole('button', { name: / 순서 이동$/ }).getByRole('img');
  await expect(badges).toHaveCount(6);
  const styles = await badges.evaluateAll(items => items.map(item => {
    const { color, backgroundColor, webkitTextStrokeWidth, textShadow } = getComputedStyle(item);
    return { label: item.getAttribute('aria-label'), color, backgroundColor, webkitTextStrokeWidth, textShadow };
  }));
  expect(new Set(styles.map(style => style.backgroundColor)).size).toBe(6);
  for (const { label, color, backgroundColor, webkitTextStrokeWidth, textShadow } of styles) {
    expect(color).toBe('rgb(255, 255, 255)');
    expect(webkitTextStrokeWidth).toBe('0px');
    expect(textShadow).toBe('none');
    expect(contrastRatio(color, backgroundColor), `${label} 이름표의 글자와 배경 대비`).toBeGreaterThanOrEqual(4.5);
  }
  await page.reload();
  await page.getByRole('button', { name: /^카테고리\s*6개$/ }).click();
  await row.getByRole('button', { name: '간식/디저트/커피 수정' }).click();
  await page.getByPlaceholder('카테고리명').fill('간식과 커피');
  await page.getByPlaceholder('예산 없음').fill('60000');
  await page.getByRole('button', { name: '카테고리 색상 선택' }).click();
  await expect(cocoa).toHaveAttribute('aria-pressed', 'true');
  await expect(usedDots).toHaveCount(6);
  await expect(cocoa.locator('span[aria-hidden]')).toBeVisible();
  const olive = page.getByRole('button', { name: '올리브', exact: true });
  await expect(olive.locator('span[aria-hidden]')).toBeHidden();
  await expect(olive.locator('span[aria-hidden]')).toHaveCSS('background-color', 'rgb(87, 103, 0)');
  await expect(olive).toHaveCSS('background-color', 'rgb(87, 103, 0)');
  await olive.click();
  const preview = page.getByRole('button', { name: '카테고리 색상 선택' }).getByRole('img', { name: '간식과 커피' });
  await expect(preview).toHaveText('간식');
  await expect(preview).toHaveCSS('background-color', 'rgb(87, 103, 0)');
  await picker.click();
  await expect(cocoa.locator('span[aria-hidden]')).toBeHidden();
  await expect(olive.locator('span[aria-hidden]')).toBeVisible();
  await expect(usedDots).toHaveCount(6);
  await page.getByRole('button', { name: '색상 선택 닫기' }).click();
  await page.getByRole('button', { name: '저장', exact: true }).click();
  await expect(list.locator('[data-category-id]').filter({ hasText: '간식과 커피' })).toContainText('월 예산: 60,000원');
  await expect(list.getByRole('img', { name: '간식과 커피' })).toHaveCSS('background-color', 'rgb(87, 103, 0)');
  await expect.poll(async () => (await readStoredCategories(request, householdId)).find(doc => textField(doc, 'name') === '간식과 커피')?.fields)
    .toMatchObject({ color: { stringValue: '#807400' }, budgetInWon: { integerValue: '60000' }, state: { stringValue: 'active' } });
});

for (const [start, end] of [[0, 12], [12, 25]]) {
  test(`[CAT-002] 25색 직접 선택 후 저장 코드와 다시 열었을 때의 흰색 체크를 확인한다 (${start + 1}~${end})`, async ({ page, request }) => {
    const householdId = await createFinanceHousehold(page, request);
    const list = await openCategorySettings(page);
    const edit = list.getByRole('button', { name: '육아비 수정', exact: true });
    const saved = list.getByRole('img', { name: '육아비', exact: true });
    const picker = page.getByRole('button', { name: '카테고리 색상 선택' });
    const palette = page.getByRole('dialog', { name: '카테고리 색상' });
    const selected = palette.getByRole('button', { pressed: true });
    const group = Object.entries(categoryColors).slice(start, end);
    expect(group).toHaveLength(end - start);
    await edit.click();
    await picker.click();
    for (const [name, { badge, stored }] of group) {
      await palette.getByRole('button', { name, exact: true, pressed: false }).click();
      await expect(picker.getByRole('img')).toHaveCSS('background-color', badge);
      await page.getByRole('button', { name: '저장', exact: true }).click();
      await expect(edit).toBeEnabled();
      await expect(saved).toHaveCSS('background-color', badge);
      await expect(saved).toHaveCSS('color', 'rgb(255, 255, 255)');
      const categories = await readStoredCategories(request, householdId);
      expect(categories.find(doc => textField(doc, 'name') === '육아비')?.fields?.color?.stringValue, name).toBe(stored);
      await edit.click();
      await picker.click();
      await expect(selected).toHaveAttribute('aria-label', name);
      await expect(selected.locator('span[aria-hidden]')).toBeVisible();
      await expect(selected.locator('svg')).toBeVisible();
      await expect(selected.locator('svg')).toHaveCSS('stroke', 'rgb(255, 255, 255)');
      await expect(palette.locator('button[aria-pressed="false"] svg')).toHaveCount(0);
    }
  });
}

test('[CAT-002] 비슷한 색의 이름표를 구분하고 설정·지출·통계에서 저장색과 흰 글씨를 유지한다', async ({ page, request }) => {
  const householdId = await createFinanceHousehold(page, request);
  const list = await openCategorySettings(page);
  for (const [name, color] of [['외식/배달', '코코아 브라운'], ['비상금', '올리브'], ['간식/커피', '자수정'], ['여행', '네이비']]) {
    await page.getByRole('button', { name: '새 카테고리 추가', exact: true }).click();
    await page.getByPlaceholder('카테고리명').fill(name);
    await page.getByRole('button', { name: '카테고리 색상 선택' }).click();
    await page.getByRole('button', { name: color, exact: true }).click();
    await page.getByRole('button', { name: '추가', exact: true }).click();
    await expect(list.getByRole('img', { name, exact: true })).toBeVisible();
  }
  const colors = [
    ['식비', '#FBBF24', 'rgb(169, 59, 0)'],
    ['외식/배달', '#704329', 'rgb(116, 81, 71)'],
    ['비상금', '#807400', 'rgb(87, 103, 0)'],
    ['간식/커피', '#9156C3', 'rgb(162, 87, 192)'],
    ['여행', '#384E92', 'rgb(0, 77, 171)'],
  ] as const;
  const saved = await readStoredCategories(request, householdId);
  for (const [name, original, expected] of colors) {
    const badge = list.getByRole('img', { name, exact: true });
    await expect(badge).toHaveCSS('background-color', expected);
    await expect(badge).toHaveCSS('color', 'rgb(255, 255, 255)');
    expect(contrastRatio('rgb(255, 255, 255)', expected)).toBeGreaterThanOrEqual(4.5);
    expect(textField(saved.find(doc => textField(doc, 'name') === name)!, 'color')).toBe(original);
  }
  await addExpenseThroughUi(page, request, { merchant: '하나로마트', amount: 38900, category: '식비' });
  await addExpenseThroughUi(page, request, { merchant: '동네 식당', amount: 24000, category: '외식/배달' });
  await addExpenseThroughUi(page, request, { merchant: '예비 지출', amount: 12000, category: '비상금' });
  await addExpenseThroughUi(page, request, { merchant: '동네 카페', amount: 4000, category: '간식/커피' });
  await addExpenseThroughUi(page, request, { merchant: '숙박비', amount: 80000, category: '여행' });
  await page.reload();
  await expect(page.locator('.calendar-glass')).toHaveAttribute('aria-busy', 'false');
  await page.getByTestId(`calendar-day-${seoulDate()}`).click();
  for (const [name, , expected] of colors) {
    await expect(page.getByTestId('expense-item').getByRole('img', { name, exact: true })).toHaveCSS('background-color', expected);
    await expect(page.getByRole('button', { name: new RegExp(`^${name}.*원`) }).getByTestId('category-color'))
      .toHaveCSS('background-color', expected);
  }
  await page.goto('/stats');
  for (const [name, , expected] of colors) {
    await expect(page.getByRole('button', { name, exact: true }).locator('i[aria-hidden]')).toHaveCSS('background-color', expected);
  }
  // 범례와 실제 차트가 다른 색으로 그려지는 경우도 확인합니다.
  const donut = page.locator('canvas:not([role="slider"])');
  await expect(donut).toBeVisible();
  await expect.poll(() => donut.evaluate((canvas: HTMLCanvasElement) => {
    const pixels = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
    const fills = new Set<string>();
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i + 3] === 255) fills.add(`rgb(${pixels[i]}, ${pixels[i + 1]}, ${pixels[i + 2]})`);
    }
    return Array.from(fills);
  })).toEqual(expect.arrayContaining(colors.map(([, , expected]) => expected)));
  await page.getByRole('button', { name: /외식\/배달.*24,000원/ }).click();
  const detail = page.getByRole('dialog', { name: '외식/배달 지출 내역' });
  await expect(detail.getByText('외식', { exact: true })).toHaveCSS('background-color', colors[1][2]);
});

test('[CAT-002] 기존 색점과 이름표를 일치시키고 직접 고른 산호색과 귤색은 재접속 후에도 유지한다', async ({ page, request }) => {
  const householdId = await createFinanceHousehold(page, request);
  const path = `households/${householdId}/categoryCatalog`;
  const [catalog] = await readFirestoreCollection(request, path);
  const old = [
    ['식비', '#FBBF24', '귤색', 'rgb(169, 59, 0)'],
    ['외식/배달', '#CBAA91', '코코아 브라운', 'rgb(116, 81, 71)'],
    ['비상금', '#F87171', '올리브', 'rgb(87, 103, 0)'],
    ['간식/커피', '#A78BFA', '자수정', 'rgb(162, 87, 192)'],
    ['여행', '#818CF8', '네이비', 'rgb(0, 77, 171)'],
  ];
  const entries = catalog.fields!.categories.arrayValue!.values!;
  for (const [name, color] of old.slice(1)) {
    entries.push({ mapValue: { fields: firestoreFields({
      categoryId: `custom_${entries.length}`, name, color, budgetInWon: null,
      state: 'active', sortOrder: entries.length, version: 1,
    }) } });
  }
  await writeFirestoreFixture(request, `${path}/current`, catalog.fields!);
  const add = await openAddTransaction(page);
  for (const [name, , , background] of old) {
    const dot = add.getByRole('button', { name, exact: true }).locator('span[aria-hidden]');
    await expect(dot).toHaveCSS('background-color', background);
  }
  await add.getByPlaceholder('가맹점명을 입력하세요').fill('비상금 확인');
  await add.locator('input[type="number"]').fill('12300');
  await add.getByRole('button', { name: '비상금', exact: true }).click();
  await add.getByRole('button', { name: '추가', exact: true }).click();
  await waitForExpense(request, '비상금 확인');
  const emergencyDot = page.getByRole('button', { name: /^비상금.*12,300원/ }).getByTestId('category-color');
  await expect(emergencyDot).toHaveCSS('background-color', 'rgb(87, 103, 0)');
  await expect(page.getByTestId('expense-item').getByRole('img', { name: '비상금' }))
    .toHaveCSS('background-color', 'rgb(87, 103, 0)');
  await page.getByRole('link', { name: '통계', exact: true }).click();
  for (const [name, , , background] of old) {
    await expect(page.getByRole('button', { name, exact: true }).locator('i[aria-hidden]'))
      .toHaveCSS('background-color', background);
  }
  const list = await openCategorySettings(page);
  const picker = page.getByRole('button', { name: '카테고리 색상 선택' });
  const badge = (name: string) => list.getByRole('img', { name, exact: true });
  for (const [name, , selected, background] of old) {
    await expect(badge(name)).toHaveCSS('background-color', background);
    await page.getByRole('button', { name: `${name} 수정`, exact: true }).click();
    await picker.click();
    await expect(page.getByRole('button', { name: selected, exact: true, pressed: true })).toHaveCSS('background-color', background);
    await page.getByRole('button', { name: '색상 선택 닫기' }).click();
    await page.getByRole('button', { name: '취소', exact: true }).click();
  }
  const saved = await readStoredCategories(request, householdId);
  for (const [name, original] of old) {
    expect(textField(saved.find(doc => textField(doc, 'name') === name)!, 'color')).toBe(original);
  }
  const explicit = [['비상금', '산호색'], ['생활비', '귤색'], ['식비', '노랑'], ['간식/커피', '보라']] as const;
  for (const [name, option] of explicit) {
    const background = categoryColors[option].badge;
    await page.getByRole('button', { name: `${name} 수정`, exact: true }).click();
    await picker.click();
    await page.getByRole('button', { name: option, exact: true }).click();
    await expect(picker.getByRole('img')).toHaveCSS('background-color', background);
    await page.getByRole('button', { name: '저장', exact: true }).click();
    await expect(page.getByRole('button', { name: `${name} 수정`, exact: true })).toBeEnabled();
    await expect(badge(name)).toHaveCSS('background-color', background);
  }
  await openCategorySettings(page);
  const reloaded = await readStoredCategories(request, householdId);
  for (const [name, option] of explicit) {
    const expected = categoryColors[option];
    expect(textField(reloaded.find(doc => textField(doc, 'name') === name)!, 'color')).toBe(expected.stored);
    await expect(badge(name)).toHaveCSS('background-color', expected.badge);
    await page.getByRole('button', { name: `${name} 수정`, exact: true }).click();
    await picker.click();
    const selected = page.getByRole('button', { name: option, exact: true, pressed: true });
    await expect(selected).toBeVisible();
    await selected.click();
    await expect(picker.getByRole('img')).toHaveCSS('background-color', expected.badge);
    await page.getByRole('button', { name: '취소', exact: true }).click();
  }
  await page.goto('/');
  await expect(emergencyDot).toHaveCSS('background-color', 'rgb(248, 121, 77)');
});

test('[CAT-002] 단독으로 쓰던 남색은 25색 중 하늘로 표시하고 이름만 바꾸면 원래 코드를 유지한다', async ({ page, request }) => {
  const householdId = await createFinanceHousehold(page, request);
  const path = `households/${householdId}/categoryCatalog`;
  const [catalog] = await readFirestoreCollection(request, path);
  const entries = catalog.fields!.categories.arrayValue!.values!;
  // 간식/커피가 없는 가구에서는 여행과 간식의 자동 보정 조합이 적용되지 않습니다.
  const categoryId = `custom_${entries.length}`;
  entries.push({ mapValue: { fields: firestoreFields({
    categoryId, name: '여행', color: '#818CF8', budgetInWon: null,
    state: 'active', sortOrder: entries.length, version: 1,
  }) } });
  await writeFirestoreFixture(request, `${path}/current`, catalog.fields!);

  const list = await openCategorySettings(page);
  await expect(list.getByRole('img', { name: '여행', exact: true })).toHaveCSS('background-color', categoryColors.하늘.badge);
  await list.getByRole('button', { name: '여행 수정', exact: true }).click();
  await page.getByRole('button', { name: '카테고리 색상 선택' }).click();
  const palette = page.getByRole('dialog', { name: '카테고리 색상' });
  await expect(palette.locator('button[aria-pressed]')).toHaveCount(25);
  await expect(palette.getByRole('button', { name: '남색', exact: true })).toHaveCount(0);
  const selected = palette.getByRole('button', { pressed: true });
  await expect(selected).toHaveAttribute('aria-label', '하늘');
  await expect(selected.locator('span[aria-hidden]')).toHaveCSS('background-color', categoryColors.하늘.dot);
  await palette.getByRole('button', { name: '색상 선택 닫기' }).click();
  await page.getByPlaceholder('카테고리명').fill('가족 여행');
  await page.getByRole('button', { name: '저장', exact: true }).click();
  await expect(list.getByRole('button', { name: '가족 여행 수정', exact: true })).toBeEnabled();
  const saved = (await readStoredCategories(request, householdId)).find(doc => documentId(doc) === categoryId);
  expect(saved?.fields).toMatchObject({ name: { stringValue: '가족 여행' }, color: { stringValue: '#818CF8' } });
  await openCategorySettings(page);
  await expect(list.getByRole('img', { name: '가족 여행', exact: true })).toHaveCSS('background-color', categoryColors.하늘.badge);
});

test('[CAT-002][CAT-003] 기본 카테고리가 새 등록에 적용되고 보관된 카테고리는 과거 거래를 보존하며 신규 선택에서 제외된다', async ({ page, request }) => {
  const householdId = await createFinanceHousehold(page, request);
  const custom = await addCategoryThroughUi(page, request, '여행비');
  const oldExpense = await addExpenseThroughUi(page, request, { merchant: '기존 여행', amount: 9000, category: '여행비' });
  const list = await openCategorySettings(page);
  const foodRow = list.locator('[data-category-id]').filter({ has: page.getByRole('button', { name: '식비 순서 이동', exact: true }) });
  await foodRow.getByTitle('기본 카테고리로 설정').click();
  await expect(foodRow.getByText('기본', { exact: true })).toBeVisible();
  const add = await openAddTransaction(page);
  await expect(add.getByRole('button', { name: '식비', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await add.getByRole('button', { name: '취소', exact: true }).click();
  await openCategorySettings(page);
  await page.getByRole('button', { name: '여행비 삭제', exact: true }).click();
  await page.getByRole('dialog', { name: '카테고리 삭제' }).getByRole('button', { name: '삭제', exact: true }).click();
  await expect(page.getByRole('button', { name: '여행비 순서 이동' })).toHaveCount(0);
  await expect.poll(async () => (await readStoredCategories(request, householdId)).find(doc => documentId(doc) === documentId(custom))?.fields?.state?.stringValue).toBe('archived');
  expect(textField((await findExpense(request, documentId(oldExpense)))!, 'category')).toBe(textField(custom, 'categoryId'));
  const edit = await openExpenseEdit(page, documentId(oldExpense));
  await expect(edit.getByRole('button', { name: '여행비', exact: true })).toHaveCount(0);
  await edit.getByRole('button', { name: '닫기', exact: true }).click();
  await page.goto('/stats');
  await expect(page.getByRole('button', { name: /여행비.*9,000원/ })).toBeVisible();
});

test('[T-LED-009][T-BUD-001][BUD-001][BUD-002] 예산 있는 지출만 잔여 예산에서 차감하고 예산 없는 지출도 월 합계에 포함한다', async ({ page, request }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const householdId = await createFinanceHousehold(page, request);
  const date = seoulDate(0, 15);
  const month = Number(date.slice(5, 7));
  await addCategoryThroughUi(page, request, '식재료', 10000);
  await addExpenseThroughUi(page, request, { merchant: '장보기', amount: 6600, category: '식재료', date });
  const groceries = page.getByRole('button', { name: /^식재료/ });
  const usage = groceries.getByRole('progressbar', { name: '식재료 예산 사용률' });
  const details = page.getByRole('dialog', { name: '식재료', exact: true });
  const amount = groceries.getByText('6,600원', { exact: true });
  const rate = groceries.getByText('(66%)', { exact: true });
  await expectInsideViewport(amount);
  await expectInsideViewport(rate);
  const [amountBox, rateBox] = await Promise.all([amount.boundingBox(), rate.boundingBox()]);
  expect(amountBox!.x + amountBox!.width).toBeLessThanOrEqual(rateBox!.x);
  await expect(groceries).not.toContainText(/건|사용|남음|초과/);
  await expect(usage).toHaveCSS('height', '6px');
  await expect(usage).toHaveAttribute('aria-valuenow', '66');
  await expect(usage).toHaveAttribute('aria-valuetext', '66% 사용');
  await groceries.click();
  await expect(details.getByText(`${month}월 · 1건`, { exact: true })).toBeVisible();
  await expect(details.getByText('6,600원 / 10,000원 (66%)', { exact: true })).toBeVisible();
  await expectInsideViewport(details.getByText('3,400원 남음', { exact: true }));
  await details.getByRole('button', { name: '닫기' }).click();

  await addExpenseThroughUi(page, request, { merchant: '추가 장보기', amount: 5400, category: '식재료', date: seoulDate(0, 16) });
  await addExpenseThroughUi(page, request, { merchant: '예산 없는 지출', amount: 7000, category: '기타', date });
  await page.goto('/');
  const remaining = page.locator('.balance-card-glass').filter({ hasText: /잔여 예산/ });
  await expect(remaining).toContainText('-2,000');
  await expect(page.locator('.balance-card-glass').filter({ hasText: /월 지출/ })).toContainText('19,000');
  await expect(page.getByRole('heading', { name: `${month}월 카테고리별 지출`, exact: true })).toBeVisible();
  await expect(page.locator('.ledger-category-card').getByRole('button')).toHaveText([/^식재료/, /^기타/]);
  const transactions = await readFirestoreCollection(request, `households/${householdId}/ledgerTransactions`);
  expect(transactions.filter(transaction => textField(transaction, 'lifecycleState') === 'active')).toHaveLength(3);
  await expect(page.getByText(/^총 \d+건$/)).toHaveCount(0);
  await expect(groceries).not.toContainText(/건|사용|남음/);
  await expect(groceries).toContainText('12,000원');
  await expect(groceries.getByText('(120%)', { exact: true })).toBeVisible();
  const overrun = groceries.getByText('2,000원 초과', { exact: true });
  await expectInsideViewport(overrun);
  await expect(overrun.locator('svg')).toBeVisible();
  await expect(usage).toHaveAttribute('aria-valuenow', '100');
  await expect(usage).toHaveAttribute('aria-valuetext', '120% 사용');
  const other = page.getByRole('button', { name: /^기타/ });
  await expect(other).toContainText('7,000원');
  await expect(other.getByText('—', { exact: true })).toBeVisible();
  await expect(other).not.toContainText(/\(--\)|%|건|사용|남음|초과/);
  await expect(other.getByRole('progressbar')).toHaveCount(0);
  await other.click();
  const otherDetails = page.getByRole('dialog', { name: '기타', exact: true });
  await expect(otherDetails.getByText(`${month}월 · 1건`, { exact: true })).toBeVisible();
  await expect(otherDetails.getByRole('button', { name: /예산 없는 지출.*7,000원/ })).toBeVisible();
  await expect(otherDetails).not.toContainText(/\(--\)|%|남음|초과/);
  await expect(otherDetails.getByRole('progressbar')).toHaveCount(0);
  await otherDetails.getByRole('button', { name: '닫기' }).click();

  await page.getByTestId(`calendar-day-${date}`).click();
  await expect(page.getByLabel('하루 지출 합계')).toHaveText('13,600원');
  await expect(page.getByTestId('expense-item')).toHaveCount(2);
  const categoryDot = groceries.getByTestId('category-color');
  await expect(categoryDot).toBeVisible();
  await expect(categoryDot).toHaveCSS('background-color', 'rgb(74, 222, 128)');
  const badge = page.getByTestId('expense-item').getByRole('img', { name: '식재료', exact: true });
  await expect(badge).toHaveText('식재');
  await expect(badge).toHaveCSS('color', 'rgb(255, 255, 255)');
  await expect(badge).toHaveCSS('background-color', 'rgb(0, 138, 0)');
  await expect(badge).toHaveCSS('text-align', 'center');
  await expectInsideViewport(badge);
  await expect(groceries).toContainText('12,000원');
  await groceries.click();
  await expect(details.getByText(`${month}월 · 2건`, { exact: true })).toBeVisible();
  await expect(details.getByText('12,000원 / 10,000원 (120%)', { exact: true })).toBeVisible();
  await expect(details.getByText('2,000원 초과', { exact: true })).toBeVisible();
  await expect(details.getByRole('button', { name: /장보기/ })).toHaveCount(2);
  await expect(details.locator('time')).toHaveText([/^16/, /^15/]);
  await details.getByRole('button', { name: '닫기' }).click();

  await page.getByRole('button', { name: '지출 추가', exact: true }).click();
  const add = page.getByRole('dialog', { name: '지출 추가', exact: true });
  await expect(add.locator('input[type="date"]')).toHaveValue(date);
  await add.getByPlaceholder('가맹점명을 입력하세요').fill('동네 마트');
  await add.locator('input[type="number"]').fill('1300');
  await add.getByPlaceholder('메모를 입력하세요').fill('우유');
  const groceriesChoice = add.getByRole('button', { name: '식재료', exact: true });
  await expect(groceriesChoice).toHaveText('식재료');
  await groceriesChoice.click();
  await expect(groceriesChoice).toHaveAttribute('aria-pressed', 'true');
  await add.getByRole('button', { name: '추가', exact: true }).click();
  await expect(add).toHaveCount(0);
  await waitForExpense(request, '동네 마트');
  await expect(groceries).toContainText('13,300원');
  await groceries.click();
  await expect(details.getByText(`${month}월 · 3건`, { exact: true })).toBeVisible();
  await expect(details.locator('time')).toHaveText([/^16/, /^15/]);
  const milk = details.getByRole('button', { name: /동네 마트.*우유.*1,300원/ });
  await expectInsideViewport(milk);
  await milk.click();
  const edit = page.getByRole('dialog', { name: '지출 수정', exact: true });
  await expect(edit.getByLabel('가맹점명', { exact: true })).toHaveValue('동네 마트');
  await expect(edit.getByRole('button', { name: '식재료', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(edit.locator('input[type="date"]')).toHaveValue(date);
});

test('[BUD-001] 카테고리 상세를 스크롤하면 날짜가 그날 첫 지출과 함께 넘어간다', async ({ page, request }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  const householdId = await createFinanceHousehold(page, request);
  const accountingDate = seoulDate();
  await commitFixture(request, Array.from({ length: 10 }, (_, index) => ({
    path: `households/${householdId}/ledgerTransactions/day-${index}`,
    value: { householdId, accountingDate, merchant: `가게 ${index}`, amountInWon: 1000, categoryId: 'etc',
      transactionType: 'expense', lifecycleState: 'active', aggregateVersion: 1 },
  })));
  await page.goto('/');
  await page.getByRole('button', { name: /^기타.*10,000원/ }).click();
  const details = page.getByRole('dialog', { name: '기타', exact: true });
  const date = details.locator('time');
  const entries = details.getByRole('button', { name: /가게/ });
  await expect(entries).toHaveCount(10);
  await expect(date).toBeInViewport();
  await entries.last().scrollIntoViewIfNeeded();
  await expect(entries.first()).not.toBeInViewport();
  await expect(date).not.toBeInViewport();
  await entries.first().scrollIntoViewIfNeeded();
  await expect(date).toBeInViewport();
});

test('[CAT-002][CAT-003] 기본 카테고리 삭제와 음수 예산은 실제 서버에서 거부되어 카탈로그가 보존된다', async ({ page, request }) => {
  const householdId = await createFinanceHousehold(page, request);
  await openCategorySettings(page);
  const before = await readFirestoreCollection(request, `households/${householdId}/categoryCatalog`);
  await page.getByRole('button', { name: '기타 삭제', exact: true }).click();
  await page.getByRole('dialog', { name: '카테고리 삭제' }).getByRole('button', { name: '삭제', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '카테고리 변경 실패' })).toBeVisible();
  expect(await readFirestoreCollection(request, `households/${householdId}/categoryCatalog`)).toEqual(before);
  await page.reload();
  await page.getByRole('button', { name: /^카테고리\s*5개$/ }).click();
  await page.getByRole('button', { name: '새 카테고리 추가', exact: true }).click();
  await page.getByPlaceholder('카테고리명').fill('음수 예산');
  const budget = page.getByPlaceholder('예산 없음');
  await budget.fill('-1');
  await expect(budget).toHaveAttribute('aria-invalid', 'true');
  const budgetError = page.getByRole('alert').filter({ hasText: '월 예산' });
  await expect(budgetError).toBeVisible();
  await expect(budgetError).toHaveText('월 예산은 0원 이상의 정수로 입력해 주세요.');
  await expect(page.getByRole('button', { name: '추가', exact: true })).toBeDisabled();
  expect(await readFirestoreCollection(request, `households/${householdId}/categoryCatalog`)).toEqual(before);

  // 화면에서 막은 값도 서버에 직접 전달하면 같은 카탈로그를 보존해야 합니다.
  const { idToken } = await signInTestAccount(request);
  await expect(executeHouseholdCommand(request, {
    idToken, householdId, command: 'category.create.v1',
    payload: { category: { label: '음수 예산', color: '#4ADE80', budget: -1 } },
  })).rejects.toThrow(/^INVALID_CATEGORY_BUDGET$/);
  expect(await readFirestoreCollection(request, `households/${householdId}/categoryCatalog`)).toEqual(before);
});
