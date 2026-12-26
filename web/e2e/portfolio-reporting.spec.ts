import { expect, test } from '@playwright/test';
import { createHouseholdThroughUi, E2E_PROJECT_ID, executeHouseholdCommand, firestoreFields, resetTestAccount } from './emulator';
import { documents, fixture, runScheduled } from './portfolio-helpers';

test.beforeEach(async () => { await resetTestAccount(); });

function monthsAgo(months: number): string {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const date = new Date(`${today}T00:00:00Z`);
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() - months);
  return date.toISOString().slice(0, 10);
}

test('[T-STAT-AST-001][AST-004][AST-005][STAT-AST-001][STAT-AST-002][STAT-AST-003][STAT-006] 서로 다른 기간 baseline·금융자산 전환은 실제 이력 금액을 사용한다', async ({ page, request }) => {
  const scope = await createHouseholdThroughUi(page);
  for (const [name, type, balance] of [['예금', 'savings', 500_000], ['집', 'property', 500_000]] as const) {
    await executeHouseholdCommand(request, { ...scope, command: 'portfolio.create-asset.v1', payload: { asset: { name, type, owner: '공동', ownerRef: { kind: 'household' }, currency: 'KRW', currentBalance: balance, isActive: true, order: 1 } } });
  }
  const snapshots = [
    ['2019-01-01', 100_000], [monthsAgo(14), 200_000],
    [monthsAgo(7), 400_000], [monthsAgo(4), 600_000], [monthsAgo(1), 0],
  ] as const;
  for (const [date, balance] of snapshots) {
    await fixture(request, `households/${scope.householdId}/assetSnapshots/${date}`, {
      householdId: scope.householdId, localDate: date, total: balance, financial: balance / 2,
      byType: { savings: balance / 4, crypto: balance / 4, property: balance / 2, stock: 0 }, byOwnerRefKey: { household: balance }, ownerDisplayNames: { household: '공동' },
    });
  }
  const legacyHistoryReads: string[] = [];
  page.on('request', request => {
    const body = request.postData() ?? '';
    if (request.url().includes('google.firestore.v1.Firestore') && decodeURIComponent(body).includes('asset_history')) legacyHistoryReads.push(body);
  });
  await page.goto('/assets/stats');
  await expect(page.getByRole('button', { name: '3개월', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByText('+400,000원 (+66.67%)', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '주식', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '예적금', exact: true })).toBeEnabled();
  await expect(page.getByRole('button', { name: '공동', exact: true })).toHaveCount(0);
  // 코인은 과거에만 잔액이 있습니다. 같은 날짜의 합계와 개별 금액을 함께 확인합니다.
  await page.getByRole('button', { name: '코인', exact: true }).click();
  // 첫 3개월의 가운데 기록은 지난달 1일의 0원입니다. 실제 캔버스에 그린 한 프레임만 관찰합니다.
  const trend = page.locator('canvas[aria-label="자산 추이"]');
  const frame = await trend.evaluateHandle((canvas: HTMLCanvasElement) => {
    const context = canvas.getContext('2d')!;
    const text: string[] = [];
    const clear = context.clearRect.bind(context);
    const draw = context.fillText.bind(context);
    context.clearRect = (...args) => { text.length = 0; clear(...args); };
    context.fillText = (label, ...args) => { text.push(label); draw(label, ...args); };
    return text;
  });
  const bounds = await trend.boundingBox();
  const select = (fraction: number) => {
    const position = { x: bounds!.width * fraction, y: bounds!.height / 2 };
    return test.info().project.use.hasTouch ? trend.tap({ position }) : trend.click({ position });
  };
  const selectedText = async () => (await frame.jsonValue()).filter(text => /년 \d+월 \d+일$|^(전체|코인)\s/.test(text));
  const title = expect.stringMatching(/^\d+년 \d+월 \d+일$/);
  const current = [title, expect.stringMatching(/^전체\s+1,000,000원$/)];
  await select(0.2);
  await expect.poll(selectedText).toEqual([title, expect.stringMatching(/^전체\s+600,000원$/), expect.stringMatching(/^코인\s+150,000원$/)]);
  await select(0.9);
  await expect.poll(selectedText).toEqual(current);
  await select(0.5);
  // 0원 지점은 직전 선택을 해제하고 인접한 유효 날짜로 건너뛰지도 않습니다.
  await expect.poll(selectedText).toEqual([]);
  await select(0.9);
  await expect.poll(selectedText).toEqual(current);
  await select(0.9);
  await expect.poll(selectedText).toEqual([]);
  await frame.dispose();
  // 응답을 만들어 주지 않고 실제 SDK 요청 수와 화면 전환을 관찰합니다.
  const historyReads: string[] = [];
  page.on('request', request => {
    if (!request.url().includes('google.firestore.v1.Firestore')) return;
    const body = request.postData() ?? '';
    // Web SDK getDocs는 Listen WebChannel의 addTarget으로도 전송됩니다.
    // keepalive가 아닌 실제 assetSnapshots 조회 대상 재전송을 관찰합니다.
    const decoded = Array.from(new URLSearchParams(body).values()).join('\n');
    if (`${body}\n${decoded}`.includes('assetSnapshots')) historyReads.push(body);
  });
  await page.evaluate(() => {
    const runtime = window as typeof window & { e2eStatisticsLoading: boolean; e2eStatisticsObserver: MutationObserver };
    runtime.e2eStatisticsLoading = false;
    runtime.e2eStatisticsObserver = new MutationObserver(() => {
      if (document.querySelector('[role="status"]')?.textContent?.includes('불러오는 중')) runtime.e2eStatisticsLoading = true;
    });
    runtime.e2eStatisticsObserver.observe(document.body, { childList: true, subtree: true });
  });
  for (const [label, change] of [['6개월', '+600,000원 (+150.00%)'], ['1년', '+800,000원 (+400.00%)'], ['전체 기간', '+900,000원 (+900.00%)'], ['3개월', '+400,000원 (+66.67%)']]) {
    await page.getByRole('button', { name: label, exact: true }).click();
    await expect(page.getByText(change, { exact: true })).toBeVisible();
  }
  await page.getByRole('button', { name: '전체자산', exact: true }).click();
  await expect(page.getByText('+200,000원 (+66.67%)', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '부동산', exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => {
    const runtime = window as typeof window & { e2eStatisticsLoading: boolean; e2eStatisticsObserver: MutationObserver };
    runtime.e2eStatisticsObserver.disconnect(); return runtime.e2eStatisticsLoading;
  })).toBe(false);
  expect(historyReads).toEqual([]);
  expect(legacyHistoryReads).toEqual([]);
  expect(await page.locator('canvas').count()).toBeGreaterThan(0);
});

test.describe('자산 변동 차트 터치', () => {
  test.use({ hasTouch: true, viewport: { width: 360, height: 740 } });

  test('[STAT-AST-002] 기간 이동 후 배경 강조가 남지 않고 일별·월별 상세를 좁은 화면에서 읽을 수 있다', async ({ page, request }) => {
    const { householdId } = await createHouseholdThroughUi(page);
    const month = monthsAgo(1).slice(0, 7);
    for (const [day, total] of [['01', 100_000], ['02', 120_000], ['03', 110_000]] as const) {
      const localDate = `${month}-${day}`;
      await fixture(request, `households/${householdId}/assetSnapshots/${localDate}`, {
        householdId, localDate, total, financial: total, byType: { savings: total },
        byOwnerRefKey: { household: total }, ownerDisplayNames: { household: '공동' },
      });
    }
    await page.goto('/assets/stats');
    const chart = page.locator('section').filter({ has: page.getByRole('heading', { name: '자산 변동 차트' }) }).last();
    for (const direction of ['이전', '다음', '이전']) {
      const arrow = chart.getByRole('button', { name: `${direction} 변동 기간` });
      await arrow.tap();
      await expect(arrow).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    }
    for (const view of ['일별', '월별']) {
      if (view === '월별') await chart.getByRole('button', { name: view, exact: true }).tap();
      const details = chart.getByRole('button', { name: `${view} 자산 변동` });
      await expect(details).toHaveCSS('color', 'rgb(0, 0, 0)');
      await details.tap();
      await expect(details).toHaveCSS('color', 'rgb(0, 0, 0)');
      const table = chart.getByRole('table');
      await expect(table.getByText(view === '일별' ? '-10,000원' : '+10,000원', { exact: true })).toBeVisible();
      const row = table.getByRole('rowheader').first();
      expect(await row.evaluate(cell => cell.getBoundingClientRect().height)).toBeLessThanOrEqual(30);
      await details.tap();
    }
  });
});

test('[STAT-005] 잘못된 실제 저장 이력은 빈 성공으로 숨기지 않고 통계 실패를 표시한다', async ({ page, request }) => {
  const scope = await createHouseholdThroughUi(page);
  await fixture(request, `households/${scope.householdId}/assetSnapshots/invalid`, {
    householdId: scope.householdId, localDate: monthsAgo(1), total: 'not-a-number', financial: 0, byType: {}, byOwnerRefKey: {},
  });
  await page.goto('/assets/stats');
  await expect(page.getByRole('alert').filter({ hasText: '자산 통계를 불러오지 못했습니다.' })).toBeVisible();
  await expect(page.getByText('표시할 자산 데이터가 없습니다.', { exact: true })).toHaveCount(0);
});

test('[DIV-006][STAT-005] 배당 이벤트의 실제 SDK 조회 이후 변환 오류는 데이터 없음으로 숨기지 않는다', async ({ page, request }) => {
  const scope = await createHouseholdThroughUi(page);
  const year = Number(monthsAgo(0).slice(0, 4));
  // 저장 계약이 깨진 데이터를 주입합니다. SDK와 조회·정렬·화면 오류 경로는 실제 코드를 실행합니다.
  for (const suffix of ['a', 'b']) {
    await fixture(request, `dividend_events/invalid-name-${suffix}`, {
      householdId: scope.householdId, eventId: `kind:invalid-${suffix}:069500`, stockCode: '069500',
      stockName: { invalid: true }, recordDate: `${year}-01-01`, paymentDate: `${year}-01-15`,
      perShareAmount: 10, eligibleQuantity: 1, totalAmount: 10, status: 'paid',
    });
  }
  await page.goto('/assets/stats');
  const card = page.locator('div.rounded-2xl').filter({ has: page.getByRole('heading', { name: '배당금 현황', exact: true }) }).last();
  const alert = card.getByRole('alert');
  await expect(alert).toHaveText(/^배당금 정보를 불러오지 못했습니다\.\s*다시 시도$/);
  const retry = alert.getByRole('button', { name: '다시 시도', exact: true });
  await expect(retry).toBeVisible();
  await expect(retry).toBeEnabled();
  await expect(card.getByTestId('annual-dividend')).toHaveText('조회 실패');
  await expect(card.getByText('데이터 없음', { exact: true })).toHaveCount(0);
});

test('[T-DIV-001][T-DIV-004][T-DIV-007][T-JOB-DIV-001][DIV-001][DIV-003][DIV-004][DIV-006][JOB-DIV-001] 원천 자산이 없어도 배당을 보존하고 월 상세에서 0주만 숨긴다', async ({ page, request }) => {
  const scope = await createHouseholdThroughUi(page);
  const year = Number(monthsAgo(0).slice(0, 4));
  // 이미 수집·확정한 과거 공시만 시작 fixture로 준비합니다. 신규 외부 공시 수집을 대역하지 않습니다.
  await fixture(request, 'dividend_events/confirmed-disclosure', {
    schemaVersion: 1, eventId: 'kind:disclosure-001:069500', householdId: scope.householdId,
    instrumentCode: '069500', stockCode: '069500', stockName: 'E2E 확정 ETF', instrumentName: 'E2E 확정 ETF', sourceDisclosureId: 'disclosure-001',
    recordDate: `${year}-01-01`, paymentDate: `${year}-01-15`, perShareAmount: 120,
    eligibleQuantity: 10, totalAmount: 1_200, status: 'fixed', aggregateVersion: 1, sourceAssetIds: ['already-deleted-asset'],
  });
  await fixture(request, 'dividend_events/zero-quantity-disclosure', {
    schemaVersion: 1, eventId: 'kind:zero-quantity:476550', householdId: scope.householdId,
    instrumentCode: '476550', stockCode: '476550', stockName: 'E2E 기준 수량 0주', instrumentName: 'E2E 기준 수량 0주', sourceDisclosureId: 'zero-quantity',
    recordDate: `${year}-01-01`, paymentDate: `${year}-01-15`, perShareAmount: 66,
    eligibleQuantity: 0, totalAmount: 0, status: 'fixed', aggregateVersion: 1, sourceAssetIds: ['another-deleted-asset'],
  });
  await runScheduled('dividendHourly', `${year}-01-15T09:00:00+09:00`);
  const paidEvents = await documents(request, 'dividend_events');
  expect(paidEvents.find(event => event.id === 'confirmed-disclosure')).toMatchObject({ status: 'paid', eligibleQuantity: 10, totalAmount: 1_200 });
  expect(paidEvents.find(event => event.id === 'zero-quantity-disclosure')).toMatchObject({ status: 'paid', eligibleQuantity: 0, totalAmount: 0 });
  const projection = (await documents(request, 'dividend_snapshots'))[0];
  expect(projection.monthlyData).toEqual([1_200, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  expect(Object.keys(projection.events as object).sort()).toEqual(['kind:disclosure-001:069500', 'kind:zero-quantity:476550']);
  const overwrite = await request.patch(`http://127.0.0.1:8080/v1/projects/${E2E_PROJECT_ID}/databases/(default)/documents/dividend_snapshots/${scope.householdId}_${year}`, {
    headers: { authorization: `Bearer ${scope.idToken}` },
    data: { fields: firestoreFields({ householdId: scope.householdId, year, monthlyData: Array(12).fill(999) }) },
  });
  expect(overwrite.status()).toBe(403);
  expect((await documents(request, 'dividend_snapshots'))[0].monthlyData).toEqual(projection.monthlyData);
  await runScheduled('dividendHourly', `${year}-01-15T10:00:00+09:00`);
  expect((await documents(request, 'dividend_snapshots'))[0].monthlyData).toEqual(projection.monthlyData);
  const projectionBeforeView = (await documents(request, 'dividend_snapshots'))[0];
  await page.goto('/assets/stats');
  const card = page.locator('div.rounded-2xl').filter({ has: page.getByRole('heading', { name: '배당금 현황', exact: true }) }).last();
  await expect(card.getByText('1,200원', { exact: true })).toBeVisible();
  await expect(card.getByText('올해 누적 배당금')).toHaveCSS('color', 'rgb(88, 107, 124)');
  await expect(card.getByTestId('annual-dividend')).toHaveCSS('color', 'rgb(239, 68, 68)');
  const canvas = card.locator('canvas');
  await canvas.scrollIntoViewIfNeeded();
  // 실제 canvas에 그려진 유일한 양수 막대의 중심을 클릭합니다. Chart/React handler를 대역하지 않습니다.
  let barPosition: { x: number; y: number } | null = null;
  await expect.poll(async () => {
    barPosition = await canvas.evaluate(element => {
      const canvas = element as HTMLCanvasElement;
      const y = Math.floor(canvas.height / 2);
      const pixels = canvas.getContext('2d')!.getImageData(0, y, canvas.width, 1).data;
      const xs = Array.from({ length: canvas.width }, (_, x) => x)
        .filter(x => pixels[x * 4] < 80 && pixels[x * 4 + 1] > 100 && pixels[x * 4 + 2] > 70 && pixels[x * 4 + 3] > 180);
      if (xs.length === 0) return null;
      const bounds = canvas.getBoundingClientRect();
      return { x: (xs[0] + xs.at(-1)!) / 2 * bounds.width / canvas.width, y: y * bounds.height / canvas.height };
    });
    return barPosition !== null;
  }).toBe(true);
  await canvas.click({ position: barPosition! });
  const detail = page.locator('div.fixed.inset-0').filter({ has: page.getByRole('heading', { name: '1월 배당금', exact: true }) }).last();
  await expect(detail.getByText('E2E 확정 ETF', { exact: true })).toBeVisible();
  await expect(detail.getByText('10주', { exact: true })).toBeVisible();
  await expect(detail.getByText('E2E 기준 수량 0주', { exact: true })).toHaveCount(0);
  await expect(detail.getByText('1,200원', { exact: true })).toHaveCount(2);
  const amount = detail.getByRole('listitem').getByText('1,200원', { exact: true });
  await expect(amount).toHaveCSS('color', 'rgb(206, 31, 45)');
  const total = detail.getByText('1,200원', { exact: true }).first();
  for (const property of ['font-variant-numeric', 'font-weight']) {
    await expect(amount).toHaveCSS(property, await total.evaluate((el, key) => getComputedStyle(el).getPropertyValue(key), property));
  }
  expect((await documents(request, 'dividend_snapshots'))[0]).toEqual(projectionBeforeView);
  await detail.getByRole('button').click();
  await card.getByRole('button', { name: '이전 배당 연도' }).click();
  await expect(card.getByText(`${year - 1}년`, { exact: true })).toBeVisible();
  await expect(card.getByText('데이터 없음', { exact: true })).toBeVisible();
  await expect(card.getByTestId('annual-dividend')).not.toHaveCSS('color', 'rgb(239, 68, 68)');
  // 기존 연간 데이터의 짧은 월 배열도 실제 SDK를 거쳐 12개월 조회로 복원합니다.
  await fixture(request, `dividend_snapshots/${scope.householdId}_${year - 1}`, { householdId: scope.householdId, year: year - 1, monthlyData: [50, ...Array(9).fill(0)] });
  await card.getByRole('button', { name: '다음 배당 연도' }).click();
  await expect(card.getByText('1,200원', { exact: true })).toBeVisible();
  await card.getByRole('button', { name: '이전 배당 연도' }).click();
  await expect(card.getByText('50원', { exact: true })).toBeVisible();
});

test('[AST-008][JOB-AST-001][JOB-AST-002][JOB-AST-003] 빈 가구의 실제 평가 Scheduler는 사라진 자산 scope를 명시적 0으로 기록한다', async ({ page, request }) => {
  const scope = await createHouseholdThroughUi(page);
  await fixture(request, `households/${scope.householdId}/assetSnapshots/2025-01-01`, {
    schemaVersion: 1, householdId: scope.householdId, localDate: '2025-01-01', total: 100_000, financial: 100_000,
    byType: { stock: 100_000 }, byOwnerRefKey: { 'profile:archived-owner': 100_000 }, ownerDisplayNames: { 'profile:archived-owner': '과거 명의자' },
  });
  await runScheduled('assetValuationDaily', '2025-01-02T23:55:00+09:00');
  const snapshot = (await documents(request, `households/${scope.householdId}/assetSnapshots`)).find(x => x.localDate === '2025-01-02');
  expect(snapshot).toMatchObject({ total: 0, financial: 0, byType: { stock: 0 }, byOwnerRefKey: { 'profile:archived-owner': 0 } });
  expect(await documents(request, 'asset_history')).toEqual([]);
});

test('[T-DIV-005][DIV-002][DIV-005][DIV-006] 발표 배당 예상액을 표시하고 자산 삭제 후에도 최근 보유 이력으로 확정 수량을 복구한다', async ({ page, request }) => {
  const scope = await createHouseholdThroughUi(page);
  const asset = await executeHouseholdCommand<{ assetId: string }>(request, { ...scope, command: 'portfolio.create-asset.v1', payload: { asset: { name: '배당 ETF 계좌', type: 'stock', owner: '가구', ownerRef: { kind: 'household' }, currentBalance: 0, currency: 'KRW', order: 1, isActive: true } } });
  const holding = await executeHouseholdCommand<{ positionId: string }>(request, { ...scope, command: 'portfolio.add-position.v1', payload: { assetId: asset.assetId, positionKind: 'stock', expectedAssetVersion: 1, position: { assetId: asset.assetId, stockCode: '069500', stockName: 'E2E 배당 ETF', market: 'KRX', instrumentType: 'etf', holdingType: 'stock', quantity: 5, avgPrice: 1_000, currentPrice: 1_000 } } });
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const shift = (days: number) => new Date(Date.parse(`${today}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
  const paymentDate = shift(7);
  await fixture(request, 'dividend_events/announced-e2e', { schemaVersion: 1, eventId: 'kind:e2e-announced:069500', householdId: scope.householdId, instrumentCode: '069500', instrumentName: 'E2E 배당 ETF', stockCode: '069500', stockName: 'E2E 배당 ETF', sourceDisclosureId: 'e2e-announced', recordDate: shift(2), paymentDate, perShareAmount: 30, status: 'announced', aggregateVersion: 1, sourceAssetIds: [asset.assetId] });
  await page.goto('/assets/stats');
  const card = page.locator('div.rounded-2xl').filter({ has: page.getByRole('heading', { name: '배당금 현황', exact: true }) }).last();
  // 새로고침하면 올해로 돌아오므로 연말에는 예상액과 확정액 모두 지급 연도에서 확인합니다.
  const selectPaymentYear = async () => {
    const paymentYear = Number(paymentDate.slice(0, 4));
    const selectedYear = card.getByText(/^\d{4}년$/);
    if (await selectedYear.innerText() === `${paymentYear - 1}년`) {
      await card.getByRole('button', { name: '다음 배당 연도' }).click();
    }
    await expect(selectedYear).toHaveText(`${paymentYear}년`);
  };
  await selectPaymentYear();
  await expect(card.getByText('150원', { exact: true })).toBeVisible();
  for (const [days, quantity] of [[1, 7], [3, 11]]) {
    await fixture(request, `households/${scope.householdId}/positionHistory/e2e-${days}`, { householdId: scope.householdId, assetId: asset.assetId, positionId: holding.positionId, instrument: { code: '069500', market: 'KRX' }, snapshotDate: shift(days), observedAt: `${shift(days)}T00:00:00Z`, sourceVersion: '1', quantity });
  }
  await executeHouseholdCommand(request, { ...scope, command: 'portfolio.delete-asset.v1', payload: { assetId: asset.assetId, expectedVersion: 2 } });
  // 삭제한 계좌의 종목 문서와 기준일 이력은 남아도 현재 예상 수량에서는 즉시 제외합니다.
  await expect(card.getByTestId('annual-dividend')).toHaveText('0원');
  const readEvent = async () => (await documents(request, 'dividend_events')).find(x => x.id === 'announced-e2e');
  await runScheduled('dividendHourly', `${shift(2)}T09:00:00+09:00`);
  const morning = await readEvent();
  expect(morning).toMatchObject({ status: 'announced' });
  expect(morning).not.toHaveProperty('eligibleQuantity');
  expect(morning).not.toHaveProperty('totalAmount');
  await runScheduled('dividendHourly', `${shift(2)}T19:00:00+09:00`);
  expect(await readEvent()).toMatchObject({ status: 'fixed', eligibleQuantity: 7, totalAmount: 210 });
  await page.reload();
  await selectPaymentYear();
  await expect(card.getByText('210원', { exact: true })).toBeVisible();
});


test('[STAT-005][STAT-006] 자산 목록의 늦은 시세 갱신 완료 뒤 통계 차트와 선택을 보존한다', async ({ page, request }) => {
  const scope = await createHouseholdThroughUi(page);
  const year = Number(monthsAgo(0).slice(0, 4));
  await executeHouseholdCommand(request, { ...scope, command: 'portfolio.create-asset.v1', payload: {
    asset: { name: '갱신 확인 예금', type: 'savings', owner: '공동', ownerRef: { kind: 'household' },
      currency: 'KRW', currentBalance: 100_000, isActive: true, order: 1 },
  } });
  const writeHistory = (total: number) => fixture(request, `households/${scope.householdId}/assetSnapshots/${monthsAgo(4)}`, {
    householdId: scope.householdId, localDate: monthsAgo(4), total, financial: total,
    byType: { savings: total }, byOwnerRefKey: { household: total }, ownerDisplayNames: { household: '공동' },
  });
  const writeDividend = (value: number) => fixture(request, `dividend_snapshots/${scope.householdId}_${year - 1}`, {
    householdId: scope.householdId, year: year - 1, monthlyData: [value, ...Array(11).fill(0)], events: {},
  });
  await writeHistory(80_000);
  await writeDividend(50);
  let releaseCommand!: () => void;
  let releaseHistory!: () => void;
  const commandGate = new Promise<void>(resolve => { releaseCommand = resolve; });
  const historyGate = new Promise<void>(resolve => { releaseHistory = resolve; });
  let commandHeld = false;
  let historyHeld = false;
  let pauseHistory = false;
  await page.route('**/executeHouseholdCommand', async route => {
    if (route.request().method() !== 'POST' || route.request().postDataJSON()?.data?.command !== 'portfolio.refresh-market-values.v1') {
      await route.continue(); return;
    }
    // 실제 서버 실행·응답을 그대로 사용하고 전달 시점만 늦춥니다.
    const response = await route.fetch();
    expect((await response.json()).result.result.kind).toBe('succeeded');
    commandHeld = true;
    await commandGate;
    await route.fulfill({ response });
  });
  await page.route(url => url.hostname === '127.0.0.1' && url.port === '8080' && url.pathname.endsWith(':runQuery'), async route => {
    if (pauseHistory && (route.request().postData() ?? '').includes('assetSnapshots')) {
      historyHeld = true;
      await historyGate;
    }
    await route.continue();
  });
  try {
    await page.goto('/assets');
    await expect.poll(() => commandHeld).toBe(true);
    await page.locator('a[href="/assets/stats"]').click();
    await expect(page.locator('canvas')).toHaveCount(3);
    await page.getByRole('button', { name: '6개월', exact: true }).click();
    await expect(page.getByText('+20,000원 (+25.00%)', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '월별', exact: true }).click();
    const details = page.getByRole('button', { name: '월별 자산 변동', exact: true });
    await details.click();
    const dividend = page.locator('div.rounded-2xl').filter({ has: page.getByRole('heading', { name: '배당금 현황', exact: true }) }).last();
    await dividend.locator('button').first().click();
    await expect(dividend.getByText('50원', { exact: true })).toBeVisible();
    await page.evaluate(() => {
      const canvases = Array.from(document.querySelectorAll('canvas'));
      let removed = false;
      const observer = new MutationObserver(records => {
        if (records.some(record => Array.from(record.removedNodes).some(node => canvases.some(canvas => node === canvas || node.contains(canvas))))) removed = true;
      });
      observer.observe(document.querySelector('main')!, { childList: true, subtree: true });
      (window as typeof window & { e2eStableCharts: () => boolean }).e2eStableCharts = () => !removed && canvases.length === 3 && canvases.every(canvas => canvas.isConnected);
    });
    await writeHistory(60_000);
    await writeDividend(75);
    pauseHistory = true;
    releaseCommand();
    await expect.poll(() => historyHeld).toBe(true);
    await expect(page.locator('main').getByRole('status')).toHaveCount(0);
    await expect(details).toHaveAttribute('aria-expanded', 'true');
    await expect(dividend.getByText(`${year - 1}년`, { exact: true })).toBeVisible();
    expect(await page.evaluate(() => (window as typeof window & { e2eStableCharts: () => boolean }).e2eStableCharts())).toBe(true);
    releaseHistory();
    await expect(page.getByText('+40,000원 (+66.67%)', { exact: true })).toBeVisible();
    await expect(dividend.getByText('75원', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '6개월', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(details).toHaveAttribute('aria-expanded', 'true');
    expect(await page.evaluate(() => (window as typeof window & { e2eStableCharts: () => boolean }).e2eStableCharts())).toBe(true);
  } finally {
    releaseCommand(); releaseHistory();
    await page.unrouteAll({ behavior: 'wait' });
  }
});
