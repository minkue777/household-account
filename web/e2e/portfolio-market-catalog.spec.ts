import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { createHouseholdThroughUi, resetTestAccount } from './emulator';
import { addAssetUi, documents, modal } from './portfolio-helpers';
import { createInstrumentCatalogSourceFixture, newlyListedEtfs } from '../../functions/test/support/instrument-catalog-source-fixture';
import type { StockCatalogInstrument } from '../src/features/portfolio/instrument-catalog/domain/stockInstrumentCatalog';

async function loadProviderCatalog(): Promise<StockCatalogInstrument[]> {
  const { RemoteInstrumentCatalogRunSource } = require('../../functions/lib/adapters/firebase/portfolio/firebaseInstrumentCatalog.js');
  const fixture = createInstrumentCatalogSourceFixture();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fixture.fetch;
  try {
    // No published manifest yet. Storage reports a missing object through getMetadata().
    const source = new RemoteInstrumentCatalogRunSource({
      file: () => ({
        getMetadata: async () => { throw Object.assign(new Error('not found'), { code: 404 }); },
      }),
    });
    const run = await source.load('2026-09-16');
    expect(run.domesticSource.kind, run.domesticSource.code).toBe('success');
    expect(run.usSource.kind, run.usSource.code).toBe('success');
    return [...run.domesticSource.items, ...run.usSource.items].map((item: StockCatalogInstrument) =>
      item.code === '005930' ? { ...item, aliases: ['삼전'] } : item);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test.beforeEach(async () => { await resetTestAccount(); });

test('[MARKET-001][MARKET-003][MARKET-005] 실제 Storage SDK·gzip·checksum·IndexedDB 경계를 거친 국내/미국 종목을 로컬 검색한다', async ({ page, request }) => {
  // Raw provider responses go through the production server adapter first.
  const items = await loadProviderCatalog();
  const body = gzipSync(Buffer.from(JSON.stringify({ schemaVersion: 1, asOfDate: '2026-09-01', catalogVersion: 'e2e-v1', itemCount: items.length, items })));
  const objectName = 'market-catalog/v1/snapshots/2026-09-01/v1.json.gz';
  const manifest = { schemaVersion: 1, catalogVersion: 'e2e-v1', snapshotObject: objectName, snapshotGeneration: '1001', asOfDate: '2026-09-01', publishedAt: '2026-09-01T06:00:00+09:00', sha256: createHash('sha256').update(body).digest('hex'), itemCount: items.length };
  let storageReads = 0;
  let failRemote = false;
  // 외부 Cloud Storage HTTP 응답만 synthetic catalog로 대체합니다.
  // 앱의 Storage SDK, manifest/generation/checksum/schema 검증과 IndexedDB 저장은 실제 코드입니다.
  await page.route('https://firebasestorage.googleapis.com/**', async route => {
    const url = new URL(route.request().url());
    if (!decodeURIComponent(url.pathname).includes('market-catalog/')) throw new Error('Unexpected external Storage path');
    storageReads += 1;
    if (failRemote) { await route.fulfill({ status: 403, json: { error: { code: 403, message: 'synthetic storage outage' } } }); return; }
    if (decodeURIComponent(url.pathname).endsWith('latest.json')) {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(manifest), headers: { 'access-control-allow-origin': '*' } });
    } else if (url.searchParams.get('alt') === 'media') {
      await route.fulfill({ status: 200, contentType: 'application/octet-stream', body, headers: { 'access-control-allow-origin': '*' } });
    } else {
      await route.fulfill({ status: 200, json: { name: objectName, bucket: 'e2e-catalog', generation: '1001', size: String(body.length), contentType: 'application/gzip', type: 'file' }, headers: { 'access-control-allow-origin': '*' } });
    }
  });
  const scope = await createHouseholdThroughUi(page);
  expect(storageReads).toBe(0);
  await page.goto('/assets');
  await expect(page.getByText('등록된 자산이 없습니다.', { exact: true })).toBeVisible();
  await addAssetUi(page, { name: '검색계좌', type: '주식' });
  await page.locator('[data-asset-id]').filter({ hasText: '검색계좌' }).click();
  const detail = modal(page, '검색계좌');
  const queries: unknown[] = [];
  page.on('request', request => {
    if (request.url().endsWith('/executeHouseholdQuery')) queries.push(request.postDataJSON());
  });
  await detail.getByPlaceholder('종목명 입력').fill('삼전');
  await expect(detail.getByRole('button', { name: /삼성전자/ })).toBeVisible();
  await detail.getByPlaceholder('종목명 입력').fill('SPY');
  await expect(detail.getByRole('button', { name: /SPDR S&P 500 ETF Trust/ })).toBeVisible();
  for (const item of newlyListedEtfs) {
    await detail.getByPlaceholder('종목명 입력').fill(item.code);
    await expect(detail.getByRole('button', { name: new RegExp(item.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) })).toBeVisible();
  }
  const cachedItems = await page.evaluate(() => new Promise<StockCatalogInstrument[]>((resolve, reject) => {
    const open = indexedDB.open('household-account-reference-data');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const database = open.result;
      const read = database.transaction('instrument-catalog', 'readonly').objectStore('instrument-catalog').get('latest-v1');
      read.onerror = () => { database.close(); reject(read.error); };
      read.onsuccess = () => { database.close(); resolve(read.result.snapshot.items); };
    };
  }));
  for (const item of newlyListedEtfs) {
    expect(cachedItems.find(({ code }) => code === item.code)).toMatchObject({ ...item, instrumentType: 'ETF' });
  }
  expect(cachedItems.some(({ code }) => code === '777777' || code === '0203K0')).toBe(false);
  await detail.getByPlaceholder('종목명 입력').fill('E2E 지수');
  const searchResults = detail.getByRole('region', { name: '종목 검색 결과' });
  await expect(searchResults.getByRole('button', { name: /E2E 지수 ETF/ })).toHaveCount(30);
  for (let count = 60; count <= 510; count += 30) {
    await searchResults.evaluate(element => { element.scrollTop = element.scrollHeight; });
    await expect(searchResults.getByRole('button', { name: /E2E 지수 ETF/ })).toHaveCount(Math.min(count, 500));
  }
  const lastResult = searchResults.getByRole('button', { name: 'E2E 지수 ETF 499 900499' });
  await lastResult.scrollIntoViewIfNeeded();
  await expect(lastResult).toBeInViewport();
  await detail.getByPlaceholder('종목명 입력').fill('E2E 지수 ETF');
  await expect(searchResults.getByRole('button', { name: /E2E 지수 ETF/ })).toHaveCount(30);
  await expect.poll(() => searchResults.evaluate(element => element.scrollTop)).toBe(0);
  expect(storageReads).toBeGreaterThanOrEqual(3);
  expect(queries).toEqual([]);
  await detail.getByRole('button', { name: '닫기', exact: true }).click();
  failRemote = true;
  await page.reload();
  await page.locator('[data-asset-id]').filter({ hasText: '검색계좌' }).click();
  await detail.getByPlaceholder('종목명 입력').fill('삼전');
  await expect(detail.getByRole('button', { name: /삼성전자/ })).toBeVisible();

  await detail.getByRole('button', { name: '닫기', exact: true }).click();
  await page.getByRole('button', { name: '추가', exact: true }).click();
  const add = modal(page, '자산 추가');
  await add.getByRole('button', { name: '주식', exact: true }).click();
  await add.locator('input').first().fill('두 종목 계좌');
  await page.route('**/executeHouseholdQuery', async route => {
    const body = route.request().postDataJSON()?.data;
    if (body?.query !== 'portfolio.get-instrument-quote.v1') return route.continue();
    await route.fulfill({ json: { result: {
      contractVersion: 'household-query-response.v1', queryId: body.queryId,
      result: { kind: 'succeeded', value: {
        instrument: body.payload, priceInWon: 12_000,
        observedAt: new Date().toISOString(), provider: 'e2e-stock-quote',
      } },
    } } });
  });
  for (const name of ['삼성전자', 'E2E 지수 ETF 499']) {
    await add.getByPlaceholder('종목명 입력').fill(name);
    await add.getByRole('region', { name: '종목 검색 결과' }).getByRole('button', { name: new RegExp(name) }).first().click();
    await add.getByPlaceholder('0', { exact: true }).first().fill('2');
    await add.getByRole('button', { name: '종목 추가', exact: true }).click();
  }
  await add.getByRole('button', { name: '추가', exact: true }).click();
  await expect(add).toHaveCount(0);
  const accounts = await documents(request, `households/${scope.householdId}/assets`);
  const account = accounts.find(row => row.name === '두 종목 계좌');
  expect(account?.aggregateVersion).toBe(3);
  const positions = await documents(request, `households/${scope.householdId}/assets/${account!.id}/positions`);
  expect(positions.map(row => row.instrumentName).sort()).toEqual(['삼성전자', 'E2E 지수 ETF 499'].sort());

  await page.setViewportSize({ width: 320, height: 680 });
  await page.locator('[data-asset-id]').filter({ hasText: '검색계좌' }).click();
  const searchInput = detail.getByPlaceholder('종목명 입력');
  await searchInput.fill('삼전');
  await searchResults.getByRole('button', { name: /삼성전자/ }).first().click();
  await expect(searchInput).toBeHidden();
  await expect(detail.getByText('12,000원', { exact: true })).toBeVisible();
  await detail.getByRole('button', { name: '삼성전자 변경' }).click();
  await expect(searchInput).toBeFocused();
  await expect(searchInput).toHaveValue('삼성전자');
  await searchInput.fill('SPY');
  await searchResults.getByRole('button', { name: /SPDR S&P 500 ETF Trust/ }).click();
  await expect(detail.getByText('SPDR S&P 500 ETF Trust', { exact: true })).toBeVisible();
  await expect(detail.getByText('12,000원', { exact: true })).toBeVisible();
  await detail.getByRole('textbox', { name: '보유 수량' }).fill('2');
  await detail.getByRole('textbox', { name: /평균 매입가/ }).fill('11000');
  await expect(detail.getByRole('button', { name: '종목 추가', exact: true })).toBeEnabled();
  const dialog = page.getByRole('dialog', { name: '검색계좌' });
  expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
});
