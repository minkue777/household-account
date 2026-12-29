import { expect, test } from '@playwright/test';
import { commitFixture, firestoreFields, readExpenseDocuments, resetTestAccount, writeFirestoreFixture } from './emulator';
import { addCategoryThroughUi, addExpenseThroughUi, createFinanceHousehold, documentId, seoulDate } from './finance-helpers';

test.beforeEach(async () => { await resetTestAccount(); });

test('[SEA-001][SEA-004] 5천 건을 넘긴 검색은 같은 날짜의 경계 양쪽을 한 번씩 합산하고 삭제·분할 원본·수입을 제외한다', async ({ page, request }) => {
  const householdId = await createFinanceHousehold(page, request);
  const row = (id: number, merchant: string, amountInWon: number, patch = {}) => ({
    path: `households/${householdId}/ledgerTransactions/search-${String(id).padStart(5, '0')}`,
    value: { householdId, merchant, amountInWon, categoryId: 'etc', accountingDate: '2019-10-15',
      transactionType: 'expense', lifecycleState: 'active', aggregateVersion: 1, ...patch },
  });
  await commitFixture(request, [
    ...Array.from({ length: 4998 }, (_, i) => row(i + 1, '일상 결제', 100)),
    row(4999, '경계 삭제', 10000, { lifecycleState: 'deleted' }),
    row(5000, '경계 앞', 1200),
    row(5001, '경계 뒤', 3400),
    row(5002, '경계 분할 원본', 4600, { lifecycleState: 'superseded' }),
    row(5003, '경계 수입', 9000, { transactionType: 'income' }),
    row(5004, '경계 과거', 700, { accountingDate: '2018-12-31' }),
  ]);

  await page.getByRole('button', { name: '검색', exact: true }).click();
  const input = page.getByPlaceholder('지출처명, 메모, 카드명, 태그 검색');
  await input.fill('경계');
  await expect(page.getByText('3건 · 5,300원', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /2019년 10월.*2건.*4,600원/ })).toBeVisible();
  await expect(page.getByText('경계 앞', { exact: true })).toBeVisible();
  await expect(page.getByText('경계 뒤', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: /2018년 12월.*1건.*700원/ }).click();
  await expect(page.getByText('경계 과거', { exact: true })).toBeVisible();
  await input.fill('경계 뒤');
  await expect(page.getByText('1건 · 3,400원', { exact: true })).toBeVisible();
});

test('[SEA-003][LED-006] 검색에서 연도를 넘겨 날짜와 금액을 수정하면 빈 달이 사라지고 기존 달에 한 번만 합산된다', async ({ page, request }) => {
  await createFinanceHousehold(page, request);
  await addExpenseThroughUi(page, request, { merchant: '연말 기존', date: '2020-12-30', amount: 5000 });
  const moved = await addExpenseThroughUi(page, request, { merchant: '연말 이동', date: '2021-01-01', amount: 1000, tags: ['여행'] });
  await page.goto('/');
  const input = page.getByPlaceholder('지출처명, 메모, 카드명, 태그 검색');
  await page.getByRole('button', { name: '검색', exact: true }).click();
  await input.fill('연말');
  await expect(page.getByText('2건 · 6,000원', { exact: true })).toBeVisible();
  await page.getByText('연말 이동', { exact: true }).click();
  const edit = page.getByRole('dialog', { name: '지출 수정' });
  await expect(edit.getByText('2021년 1월 1일 (금)', { exact: true })).toBeVisible();
  const date = edit.getByLabel('날짜', { exact: true });
  await date.fill('2020-12-31');
  await date.blur();
  await expect(edit.getByText('2020년 12월 31일 (목)', { exact: true })).toBeVisible();
  await edit.locator('input[type="number"]').fill('2100');
  await edit.getByRole('button', { name: '저장', exact: true }).click();
  await expect(page.getByText('2건 · 7,100원', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /2021년 1월/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /2020년 12월.*2건.*7,100원/ })).toBeVisible();
  // 검색은 먼저 낙관적으로 갱신되므로, 원래 문서의 저장이 끝난 뒤 다시 엽니다.
  await expect.poll(async () => {
    const ledger = await readExpenseDocuments(request);
    return { count: ledger.length, saved: ledger.find(row => documentId(row) === documentId(moved))?.fields };
  }).toMatchObject({ count: 2, saved: firestoreFields({
    accountingDate: '2020-12-31', amountInWon: 2100, tags: ['여행'],
  }) });
  await page.reload();
  await page.getByRole('button', { name: '검색', exact: true }).click();
  await input.fill('여행');
  await expect(page.getByRole('button', { name: /2020년 12월.*1건.*2,100원/ })).toBeVisible();
  await expect(page.getByText('연말 이동', { exact: true })).toBeVisible();
});

test('[T-SEA-001][SEA-001][SEA-002][SEA-004][SEA-005] 전체기간 검색은 과거 가맹점·메모·카드 별칭·마스킹과 월별 합계를 실제 SDK로 읽는다', async ({ page, request }) => {
  const householdId = await createFinanceHousehold(page, request);
  const newest = await addExpenseThroughUi(page, request, { merchant: '공통 카페 현재', amount: 3000, memo: '구독영수증', date: seoulDate() });
  await addExpenseThroughUi(page, request, { merchant: '공통 카페 과거', amount: 4500, memo: '출장영수증', date: '2020-02-13' });
  // 카드 수집 경계는 별도 ingestion E2E가 담당합니다. 이 fixture는 생성 당시
  // 저장되는 카드 증거를 입력으로 삼아 실제 공개 Query/SDK/검색 UI를 검증합니다.
  await writeFirestoreFixture(request, `households/${householdId}/ledgerTransactions/${documentId(newest)}`, {
    ...newest.fields!, cardType: { stringValue: 'card' }, cardDisplay: { stringValue: '국민카드(2972)' },
    cardEvidence: { stringValue: '국민카드(2972)' }, cardLastFour: { stringValue: '2972' },
  });
  await page.goto('/');
  await page.getByRole('button', { name: '검색', exact: true }).click();
  const input = page.getByPlaceholder('지출처명, 메모, 카드명, 태그 검색');
  const search = page.locator('div.fixed').filter({ has: input });
  await expect(page.locator('input[type="date"]')).toHaveCount(0);
  await input.fill('공통 카페');
  await expect(page.getByText('2건 · 7,500원', { exact: true })).toBeVisible();
  const monthHeaders = page.getByRole('button').filter({ hasText: /^\d{4}년 \d+월.*건/ });
  await expect(monthHeaders).toHaveCount(2);
  await expect(monthHeaders.nth(0)).toContainText(`${seoulDate().slice(0, 4)}년 ${Number(seoulDate().slice(5, 7))}월`);
  await expect(monthHeaders.nth(1)).toContainText('2020년 2월');
  await expect(monthHeaders.nth(1)).toContainText('4,500원');
  await monthHeaders.nth(1).click();
  await expect(search.getByText('공통 카페 과거', { exact: true })).toBeVisible();
  for (const keyword of ['구독영수증', '국민', 'KB', '2972', '국민카드(2972)', '국민카드(29**)', '국민카드(29xx)']) {
    await input.fill(keyword);
    await expect(page.getByText('1건 · 3,000원', { exact: true })).toBeVisible();
    await expect(search.getByText('공통 카페 현재', { exact: true })).toBeVisible();
  }
  await input.fill('국민카드(3972)');
  await expect(page.getByText('"국민카드(3972)"에 대한 검색 결과가 없습니다.', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '검색어 지우기' }).click();
  await expect(input).toHaveValue('');
  await expect(input).toBeFocused();
  await expect(page.getByText('2건 · 7,500원', { exact: true })).toHaveCount(0);
  await expect(page.locator('p[role="alert"]')).toHaveCount(0);
});

test('[T-SEA-002][SEA-001][SEA-003] 검색 결과 편집 후 합계가 갱신되고 검색어를 바꾸면 이전 결과가 남지 않는다', async ({ page, request }) => {
  await createFinanceHousehold(page, request);
  await addExpenseThroughUi(page, request, { merchant: '검색에서 수정', amount: 3000 });
  await page.goto('/');
  await page.getByRole('button', { name: '검색', exact: true }).click();
  const input = page.getByPlaceholder('지출처명, 메모, 카드명, 태그 검색');
  const search = page.locator('div.fixed').filter({ has: input });
  await input.fill('검색에서');
  await search.getByText('검색에서 수정', { exact: true }).click();
  const edit = page.getByRole('dialog', { name: '지출 수정' });
  await edit.locator('input[type="number"]').fill('7200');
  await edit.getByPlaceholder('메모를 입력하세요').fill('새 검색어');
  await edit.getByRole('button', { name: '저장', exact: true }).click();
  await expect(page.getByText('1건 · 7,200원', { exact: true })).toBeVisible();
  await input.fill('없는 거래');
  await expect(page.getByText('"없는 거래"에 대한 검색 결과가 없습니다.', { exact: true })).toBeVisible();
  await expect(search.getByText('검색에서 수정', { exact: true })).toHaveCount(0);
  await input.fill('새 검색어');
  await expect(page.getByText('1건 · 7,200원', { exact: true })).toBeVisible();
});

test('[T-SEA-002][T-SEA-003][SEA-003][SEA-004] 50건이 넘어도 월 전체를 바로 펼치고 과거 거래 수정 후 해당 월을 유지한다', async ({ page, request }) => {
  const householdId = await createFinanceHousehold(page, request);
  await addExpenseThroughUi(page, request, { merchant: '페이지 거래 과거 수정', amount: 100, date: '2020-01-15' });
  // 이 테스트의 입력은 과거에 저장된 원장입니다. 생성 API를 대체하지 않고
  // 실제 SDK 검색·월별 표시와 앞서 Command로 생성한 거래의 수정까지 검증합니다.
  for (let offset = 0; offset < 51; offset += 10) {
    await Promise.all(Array.from({ length: Math.min(10, 51 - offset) }, (_, index) => {
      const number = offset + index + 1;
      return writeFirestoreFixture(request, `households/${householdId}/ledgerTransactions/search-page-${String(number).padStart(3, '0')}`, firestoreFields({
        householdId, merchant: `페이지 거래 ${String(number).padStart(3, '0')}`, amountInWon: 100,
        categoryId: 'etc', accountingDate: '2020-02-15', localTime: '12:00', transactionType: 'expense', lifecycleState: 'active', aggregateVersion: 1,
      }));
    }));
  }
  await Promise.all(Array.from({ length: 10 }, (_, index) => writeFirestoreFixture(request,
    `households/${householdId}/ledgerTransactions/search-older-${index}`, firestoreFields({ householdId,
      merchant: `페이지 거래 과거 ${index}`, amountInWon: 100, categoryId: 'etc', accountingDate: '2020-01-16',
      localTime: '12:00', transactionType: 'expense', lifecycleState: 'active', aggregateVersion: 1,
    }))));
  await page.goto('/');
  await page.getByRole('button', { name: '검색', exact: true }).click();
  const input = page.getByPlaceholder('지출처명, 메모, 카드명, 태그 검색');
  const search = page.locator('div.fixed').filter({ has: input });
  await input.fill('페이지 거래');
  await expect(search.getByText('62건 · 6,200원', { exact: true })).toBeVisible();
  await expect(search.getByText(/^페이지 거래 \d{3}$/)).toHaveCount(51);
  await expect(search.getByRole('button', { name: '이전 거래에서 더 검색' })).toHaveCount(0);
  const olderMonth = search.getByRole('button', { name: /2020년 1월/ });
  await olderMonth.click();
  await expect(search.getByText('페이지 거래 과거 수정', { exact: true })).toBeVisible();
  await expect(search.getByText(/^페이지 거래 \d{3}$/)).toHaveCount(0);
  await search.getByText('페이지 거래 과거 수정', { exact: true }).scrollIntoViewIfNeeded();
  const scroller = search.locator('[aria-busy]');
  const scrollBefore = await scroller.evaluate(element => element.scrollTop);
  expect(scrollBefore).toBeGreaterThan(0);
  await expect(search.getByText('62건 · 6,200원', { exact: true })).toBeInViewport({ ratio: 1 });
  await search.getByText('페이지 거래 과거 수정', { exact: true }).click();
  const edit = page.getByRole('dialog', { name: '지출 수정' });
  await edit.locator('input[type="number"]').fill('700');
  await edit.getByPlaceholder('메모를 입력하세요').fill('같은 월에서 이어서 수정');
  await edit.getByRole('button', { name: '저장', exact: true }).click();
  await expect(edit).toHaveCount(0);
  await expect(search.locator('[aria-busy]')).toHaveAttribute('aria-busy', 'false');
  await expect(olderMonth).toHaveAttribute('aria-expanded', 'true');
  await expect(search.getByText('62건 · 6,800원', { exact: true })).toBeVisible();
  await expect(search.getByText(/같은 월에서 이어서 수정/)).toBeVisible();
  await expect.poll(() => scroller.evaluate(element => element.scrollTop)).toBeCloseTo(scrollBefore, 0);
  await search.getByText('페이지 거래 과거 수정', { exact: true }).click();
  await expect(edit.locator('input[type="number"]')).toHaveValue('700');
  await expect(edit.getByPlaceholder('메모를 입력하세요')).toHaveValue('같은 월에서 이어서 수정');
});

test('[T-LED-009][T-STAT-005][STAT-001][STAT-002][STAT-003][STAT-004][LED-006] 3·6·12개월과 지정 기간은 서로 다른 실제 합계를 표시하며 차트와 카테고리 월별 상세가 작동한다', async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await createFinanceHousehold(page, request);
  for (const [offset, amount] of [[0, 1100], [-2, 2200], [-5, 4400], [-11, 8800], [-13, 17600]]) {
    await addExpenseThroughUi(page, request, { merchant: `통계 ${offset}개월`, amount, date: seoulDate(offset), category: '식비' });
  }
  await page.goto('/stats');
  const total = page.getByLabel('총 지출', { exact: true });
  await expect(total).toHaveText('16,500원');
  await expect(page.getByRole('button', { name: '식비', exact: true }).locator('[aria-hidden="true"]'))
    .toHaveCSS('background-color', 'rgb(255, 181, 46)');
  for (const [period, expected] of [['3개월', '3,300원'], ['6개월', '7,700원'], ['1년', '16,500원'], ['3개월', '3,300원']]) {
    await page.getByRole('button', { name: period, exact: true }).click();
    await expect(total).toHaveText(expected);
    await expect(page.locator('canvas')).toHaveCount(2);
    await expect(page.getByRole('button', { name: new RegExp(`식비.*${expected}.*100%`) })).toBeVisible();
  }
  await page.getByRole('button', { name: /식비.*3,300원.*100%/ }).click();
  const detail = page.getByRole('dialog', { name: '식비 지출 내역' });
  const foodCircle = detail.locator('[aria-hidden="true"]').filter({ hasText: /^식비$/ });
  await expect(foodCircle).toHaveCSS('background-color', 'rgb(177, 107, 0)');
  await expect(foodCircle).toHaveCSS('color', 'rgb(255, 255, 255)');
  await expect(foodCircle).toHaveCSS('-webkit-text-stroke-width', '0px');
  await expect(foodCircle).toHaveCSS('text-shadow', 'none');
  await expect(detail.getByText('2건 · 3,300원', { exact: true })).toBeVisible();
  const months = detail.getByRole('button', { name: /년 .*월/ });
  await expect(months).toHaveCount(2);
  for (const [index, offset, amount] of [[0, 0, '1,100원'], [1, -2, '2,200원']] as const) {
    const date = seoulDate(offset);
    await expect(months.nth(index)).toContainText(`${date.slice(0, 4)}년 ${Number(date.slice(5, 7))}월`);
    await expect(months.nth(index)).toContainText(amount);
    await expect(months.nth(index)).toHaveAttribute('aria-expanded', 'false');
  }
  await expect(detail.getByText('통계 0개월', { exact: true })).toHaveCount(0);
  const monthBackground = await months.nth(0).evaluate(element => getComputedStyle(element).backgroundColor);
  await months.nth(0).hover();
  await expect(months.nth(0)).not.toHaveCSS('background-color', monthBackground);
  await page.mouse.move(0, 0);
  await expect(months.nth(0)).toHaveCSS('background-color', monthBackground);
  await detail.getByRole('button', { name: '닫기', exact: true }).focus();
  await page.keyboard.press('Tab');
  await expect(months.nth(0)).toBeFocused();
  await expect(months.nth(0)).not.toHaveCSS('outline-style', 'none');
  await page.keyboard.press('Enter');
  await expect(months.nth(0)).toHaveAttribute('aria-expanded', 'true');
  await expect(months.nth(0)).toHaveCSS('background-color', 'rgb(236, 253, 245)');
  await page.keyboard.press('Enter');
  await expect(months.nth(0)).toHaveAttribute('aria-expanded', 'false');
  await months.nth(0).click();
  await expect(detail.getByText('통계 0개월', { exact: true })).toBeVisible();
  await months.nth(0).hover();
  await expect(months.nth(0)).toHaveCSS('background-color', 'rgb(236, 253, 245)');
  // hover 가능한 기기에서 포인터가 같은 자리에 머물러도 접은 월에 회색이 남지 않습니다.
  await months.nth(0).click();
  await expect(months.nth(0)).toHaveAttribute('aria-expanded', 'false');
  await expect(months.nth(0)).toHaveCSS('background-color', monthBackground);
  await months.nth(0).click();
  await expect(detail.getByText('통계 0개월', { exact: true })).toBeVisible();
  await months.nth(1).click();
  await expect(detail.getByText('통계 -2개월', { exact: true })).toBeVisible();
  await expect(months.nth(0)).toHaveCSS('background-color', monthBackground);
  await expect(detail.getByText('통계 0개월', { exact: true })).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath('category-monthly.png') });
  await detail.getByRole('button', { name: '닫기', exact: true }).click();
  for (const label of ['생활비', '육아비', '식비']) await expect(page.getByRole('button', { name: label, exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: '식비', exact: true }).click();
  await expect(page.getByRole('button', { name: '식비', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await expect(total).toHaveText('3,300원');
  await page.getByRole('button', { name: '직접 선택', exact: true }).click();
  await page.getByLabel('시작 월').fill(seoulDate(-13).slice(0, 7));
  await page.getByLabel('종료 월').fill(seoulDate(-13).slice(0, 7));
  await expect(total).toHaveText('17,600원');
  await page.getByRole('button', { name: /식비.*17,600원.*100%/ }).click();
  await expect(months).toHaveCount(1);
  await expect(months).toHaveAttribute('aria-expanded', 'false');
  await months.click();
  await expect(detail.getByText('통계 -13개월', { exact: true })).toBeVisible();
  await detail.getByRole('button', { name: '닫기', exact: true }).click();
  await page.getByLabel('시작 월').fill(seoulDate().slice(0, 7));
  await expect(page.locator('p[role="alert"]')).toHaveText('시작 월은 종료 월보다 늦을 수 없습니다.');
  await expect(page.getByText('17,600원', { exact: true })).toHaveCount(0);
});

test.describe('지출 통계 모바일 터치', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test('[T-STAT-003][STAT-002][STAT-003] 그래프의 빈 월을 터치하면 금액과 전월 차이가 바뀌고 기간을 바꾸면 마지막 월로 돌아간다', async ({ page, request }) => {
    await createFinanceHousehold(page, request);
    await addExpenseThroughUi(page, request, { merchant: '두 달 전', amount: 8800, date: seoulDate(-2), category: '식비' });
    await addExpenseThroughUi(page, request, { merchant: '이번 달', amount: 2500, date: seoulDate(), category: '생활비' });
    await page.goto('/stats');
    await page.getByRole('button', { name: '3개월', exact: true }).tap();
    const chart = page.getByRole('slider', { name: '월별 지출 추이' });
    const summary = page.getByRole('group', { name: '선택한 월 지출' });
    const living = page.getByRole('button', { name: '생활비', exact: true });
    await expect(chart).toHaveAttribute('aria-valuenow', '3');
    await expect(summary).toContainText('전월 대비+2,500원');
    await expect(living).toContainText('2,500원');
    await chart.tap();
    const [year, month] = seoulDate(-1).split('-').map(Number);
    await expect(chart).toHaveAttribute('aria-valuetext', `${year}년 ${month}월 선택 3개 합계 0원`);
    await expect(summary).toContainText('전월 대비−8,800원');
    await expect(living).toContainText('생활비0원');
    await chart.press('Home');
    await expect(summary).not.toContainText('전월 대비');
    await expect(page.getByRole('button', { name: '식비', exact: true })).toContainText('8,800원');
    await page.getByRole('button', { name: '전체', exact: true }).tap();
    await expect(chart).toHaveAttribute('aria-valuetext', /전체 지출 8,800원$/);
    await page.getByRole('button', { name: '6개월', exact: true }).tap();
    await expect(chart).toHaveAttribute('aria-valuenow', '6');
    await expect(chart).toHaveAttribute('aria-valuetext', /전체 지출 2,500원$/);
    await expect(page.getByLabel('총 지출', { exact: true })).toHaveText('11,300원');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });

  test('[T-STAT-005][STAT-004] 월을 터치로 펼쳤다 접어도 배경 강조가 남지 않는다', async ({ page, request }) => {
    await createFinanceHousehold(page, request);
    await addExpenseThroughUi(page, request, { merchant: '월별 터치 확인', amount: 1100, category: '식비' });
    await page.goto('/stats');
    await page.getByRole('button', { name: /식비.*1,100원.*100%/ }).tap();
    const detail = page.getByRole('dialog', { name: '식비 지출 내역' });
    const month = detail.getByRole('button', { name: /년 .*월/ });
    const expense = detail.getByText('월별 터치 확인', { exact: true });
    await expect(month).toHaveAttribute('aria-expanded', 'false');
    expect(await page.evaluate(() => matchMedia('(hover: hover)').matches)).toBe(false);
    const background = await month.evaluate(element => getComputedStyle(element).backgroundColor);

    await month.tap();
    await expect(expense).toBeVisible();
    await expect(month).toHaveAttribute('aria-expanded', 'true');
    await expect(month).toHaveCSS('background-color', 'rgb(236, 253, 245)');
    await month.tap();
    await expect(expense).toHaveCount(0);
    await expect(month).toHaveAttribute('aria-expanded', 'false');
    await expect(month).toHaveCSS('background-color', background);
    await page.screenshot({ path: test.info().outputPath('category-month-touch-collapsed.png') });
  });
});

test('[STAT-003][STAT-004] 예산 카테고리만 추이 기본값으로 선택되고 통계 상세 편집·삭제가 합계를 변경한다', async ({ page, request }) => {
  await createFinanceHousehold(page, request);
  await addCategoryThroughUi(page, request, '취미활동', 20000);
  await addExpenseThroughUi(page, request, { merchant: '통계 상세 수정', amount: 7000, category: '취미활동' });
  await page.goto('/stats');
  await expect(page.getByRole('button', { name: '취미활동', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: '식비', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await page.getByRole('button', { name: /취미활동.*7,000원/ }).click();
  await page.getByRole('dialog', { name: '취미활동 지출 내역' }).getByRole('button', { name: /년 .*월/ }).click();
  await page.getByText('통계 상세 수정', { exact: true }).click();
  let edit = page.getByRole('dialog', { name: '지출 수정' });
  await edit.locator('input[type="number"]').fill('9000');
  await edit.getByRole('button', { name: '식비', exact: true }).click();
  await edit.getByRole('button', { name: '저장', exact: true }).click();
  await expect(page.getByLabel('총 지출', { exact: true })).toHaveText('9,000원');
  await page.getByRole('button', { name: /식비.*9,000원/ }).click();
  await page.getByRole('dialog', { name: '식비 지출 내역' }).getByRole('button', { name: /년 .*월/ }).click();
  await page.getByText('통계 상세 수정', { exact: true }).click();
  edit = page.getByRole('dialog', { name: '지출 수정' });
  await edit.getByRole('button', { name: '삭제', exact: true }).click();
  await page.getByRole('dialog', { name: '지출 삭제' }).getByRole('button', { name: '삭제', exact: true }).click();
  await expect(page.getByText('데이터 없음', { exact: true })).toBeVisible();
  expect((await readExpenseDocuments(request)).filter(document => document.fields?.lifecycleState?.stringValue === 'active')).toHaveLength(0);
});
