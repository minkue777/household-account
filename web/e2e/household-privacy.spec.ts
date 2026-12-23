import { createHash } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page, type Request } from '@playwright/test';
import {
  callEmulatorFunction, commitFixture, createEmulatorAccount, createHouseholdThroughUi,
  executeHouseholdCommand, observeIndexedDbOpens, readExpenseDocuments, readFirestoreCollection, resetTestAccount, writeFirestoreFixture,
} from './emulator';
import { documentId, openAddTransaction, openExpenseEdit, seoulDate } from './finance-helpers';
import { rawNotification, samsungMessage, submitRaw } from './payment-helpers';
import { documents, runScheduled } from './portfolio-helpers';

async function createPilotExpense(page: Page, request: APIRequestContext, mode: 'session' | 'enroll') {
  await resetTestAccount();
  await commitFixture(request, [
    { path: 'operations/householdPrivacy', value: { version: 1, encryptNewHouseholds: true } },
  ]);
  const { householdId, memberId, uid } = await createHouseholdThroughUi(page);
  const add = await openAddTransaction(page);
  await add.getByPlaceholder('가맹점명을 입력하세요').fill('세션 확인 서점');
  await add.locator('input[type="number"]').fill('12720');
  await add.locator('input[type="date"]').fill(seoulDate());
  await add.getByRole('button', { name: '식비', exact: true }).click();
  await add.getByRole('button', { name: '추가', exact: true }).click();
  await expect.poll(() => readExpenseDocuments(request)).toHaveLength(1);
  const [before] = await readExpenseDocuments(request);
  const path = 'households/' + householdId + '/ledgerTransactions/' + documentId(before);
  const original = before.fields!.privateFieldsV1;
  expect(original.mapValue?.fields?.amountInWon?.stringValue).toBeTruthy();
  const readHouse = async () => (await readFirestoreCollection(request, 'households'))
    .find(doc => documentId(doc) === householdId)!.fields!;
  const house = await readHouse();
  expect(house.encryptedHouseholdKey?.stringValue).toBeTruthy();
  await page.evaluate(() => localStorage.removeItem('household-account.signed-in-membership.v1'));
  await page.goto('about:blank');
  await writeFirestoreFixture(request, 'operations/devicePrivacyPilot', {
    householdId: { stringValue: householdId }, version: { integerValue: '1' },
    ...(mode === 'enroll' && { enabledAt: { timestampValue: new Date().toISOString() } }),
  });
  await writeFirestoreFixture(request, 'households/' + householdId, { ...house, devicePilot: { booleanValue: true } });
  return { householdId, memberId, uid, path, original, readHouse, house };
}

function deviceAction(req: Request): string | undefined {
  if (req.method() === 'POST' && req.url().endsWith('/syncDevicePrivacy')) return req.postDataJSON().data.action;
}

test('로그인 때 한 번 등록한 키로 다시 접속해 지출과 카테고리를 기기에서 읽는다', async ({ page, request }) => {
  const { householdId, memberId, uid, original, readHouse, house } = await createPilotExpense(page, request, 'enroll');
  const readCatalog = async () => (await readFirestoreCollection(request, 'households/' + householdId + '/categoryCatalog'))
    .find(doc => documentId(doc) === 'current')!.fields!;
  const catalog = await readCatalog();
  expect(catalog.privateFieldsV1.mapValue?.fields?.categories?.stringValue).toBeTruthy();
  expect(catalog).not.toHaveProperty('categories');
  const actions: string[] = [];
  const waitForAction = (name: string) => page.waitForResponse(res => deviceAction(res.request()) === name);
  page.on('request', req => {
    const name = deviceAction(req);
    if (name) actions.push(name);
  });
  const visit = waitForAction('visit');
  const enrolled = waitForAction('enroll');
  const confirmation = waitForAction('confirm');
  await page.goto('/');
  expect((await (await visit).json()).result).toMatchObject({ action: 'visit', autoEnroll: true });
  const reply = await enrolled;
  const { devicePublicKey } = reply.request().postDataJSON().data;
  expect((await reply.json()).result).toEqual({
    action: 'enroll', householdId, memberId, principalUid: uid,
    keyId: createHash('sha256').update(Buffer.from(devicePublicKey, 'base64')).digest('hex'),
    wrappedKey: expect.stringMatching(/^[A-Za-z0-9+/]{512}$/),
  });
  // 저장 직후 실제 카테고리 암호문까지 다시 열어야 등록이 완료됩니다.
  await page.waitForFunction(() => Object.keys(localStorage).some(key =>
    key.startsWith('household-recovery-v1:') && localStorage.getItem(key) === '1'));
  expect(actions.slice(0, 4)).toEqual(['visit', 'enroll', 'authorize', 'authorize']);
  expect((await (await confirmation).json()).result).toMatchObject({ action: 'confirm', ready: true });
  const receipts = await readFirestoreCollection(request, 'households/' + householdId + '/deviceReadiness');
  const receipt = receipts.find(doc => documentId(doc) === uid)?.fields;
  expect(receipt?.confirmedAt?.timestampValue).toBeTruthy();
  expect(receipt?.memberId?.stringValue).toBe(memberId);
  expect(receipt).not.toHaveProperty('proofHash');
  await page.waitForFunction(() => Object.keys(localStorage).some(key =>
    key.startsWith('household-recovery-v1:') && key.endsWith(':checked') && Number(localStorage.getItem(key)) > 0));

  await page.goto('about:blank');
  const remoteReads: string[] = [];
  page.on('request', req => {
    if (req.method() !== 'POST' || !req.url().endsWith('/executeHouseholdQuery')) return;
    const { query } = req.postDataJSON().data;
    if (query === 'privacy.open-fields.v1' || query === 'ledger.get-home-month.v1') remoteReads.push(query);
  });
  const reconnected = waitForAction('visit');
  const access = waitForAction('authorize');
  await page.goto('/');
  expect((await (await access).json()).result).toEqual({ action: 'authorize', householdId, memberId, principalUid: uid });
  expect((await (await reconnected).json()).result).toMatchObject({ action: 'visit', autoEnroll: true });
  await page.getByTestId('calendar-day-' + seoulDate()).click();
  const row = page.getByTestId('expense-item').filter({ hasText: '세션 확인 서점' });
  await expect(row).toContainText('12,720');
  await expect(row.getByRole('img', { name: '식비', exact: true })).toBeVisible();
  expect(actions.filter(name => name === 'enroll')).toHaveLength(1);
  expect(actions.filter(name => name === 'confirm')).toHaveLength(1);
  expect(actions.filter(name => name === 'prepare')).toHaveLength(1);
  expect(remoteReads).toEqual([]);
  expect((await readHouse()).encryptedHouseholdKey).toEqual(house.encryptedHouseholdKey);
  expect((await readExpenseDocuments(request))[0].fields?.privateFieldsV1).toEqual(original);
  expect((await readCatalog()).privateFieldsV1).toEqual(catalog.privateFieldsV1);
});

async function issueDeviceInvitation(page: Page, request: APIRequestContext) {
  const owner = await createPilotExpense(page, request, 'enroll');
  const enrollments: string[] = [];
  const trackEnrollment = (req: Request) => { if (deviceAction(req) === 'enroll') enrollments.push(req.url()); };
  page.on('request', trackEnrollment);
  await page.goto('/');
  await page.waitForFunction(() => Object.keys(localStorage).some(key =>
    key.startsWith('household-recovery-v1:') && localStorage.getItem(key) === '1'));
  expect(enrollments).toHaveLength(1);
  const pilot = (await readFirestoreCollection(request, 'operations')).find(doc => documentId(doc) === 'devicePrivacyPilot')!;
  await writeFirestoreFixture(request, 'operations/devicePrivacyPilot', { ...pilot.fields, inboxReady: { booleanValue: true } });

  await page.goto('/settings');
  await page.getByRole('button', { name: '코드 생성', exact: true }).click();
  const code = await page.locator('code').filter({ hasText: /^[A-Z0-9]{8}$/ }).innerText();
  await expect(page.getByRole('button', { name: /새 가구원 초대|기존 가구원 연결/ })).toHaveCount(0);
  await expect(page.getByText('이 기기 관리', { exact: true })).toHaveCount(0);
  return { owner, code, enrollments, trackEnrollment };
}

async function expectLinkedExpense(page: Page, householdId: string, memberId: string, uid: string) {
  await page.goto('about:blank');
  const remoteReads: string[] = [];
  page.on('request', req => {
    if (req.method() !== 'POST' || !req.url().endsWith('/executeHouseholdQuery')) return;
    const { query } = req.postDataJSON().data;
    if (query === 'privacy.open-fields.v1' || query === 'ledger.get-home-month.v1') remoteReads.push(query);
  });
  const access = page.waitForResponse(res => deviceAction(res.request()) === 'authorize');
  await page.goto('/');
  expect((await (await access).json()).result).toEqual({ action: 'authorize', householdId, memberId, principalUid: uid });
  await page.getByTestId('calendar-day-' + seoulDate()).click();
  const row = page.getByTestId('expense-item').filter({ hasText: '세션 확인 서점' });
  await expect(row).toContainText('12,720');
  await expect(row.getByRole('img', { name: '식비', exact: true })).toBeVisible();
  expect(remoteReads).toEqual([]);
}

test('자동 등록 종료 후 초대 코드로 같은 계정의 새 기기를 연결하고 재접속해 지출을 읽는다', async ({ page, browser, request, baseURL }) => {
  const { owner, code, enrollments, trackEnrollment } = await issueDeviceInvitation(page, request);
  const { householdId, memberId, uid, original } = owner;
  const context = await browser.newContext({ baseURL, locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
  try {
    const other = await context.newPage();
    other.on('request', trackEnrollment);
    await other.goto('/');
    const visit = other.waitForResponse(res => deviceAction(res.request()) === 'visit');
    await other.getByRole('button', { name: '테스트 계정으로 로그인' }).click();
    expect((await (await visit).json()).result).toEqual({ action: 'visit', settled: true });
    await other.goto('/settings');
    await other.getByRole('button', { name: '코드 생성', exact: true }).click();
    await expect(other.getByText('이 기기 관리', { exact: true })).toHaveCount(0);
    await other.getByLabel('초대 코드', { exact: true }).fill(code);
    await other.getByRole('button', { name: '연결하기', exact: true }).click();
    await expect(page.getByText('새 기기에 연결 승인을 보냈습니다.')).toBeVisible();
    await expect(other.getByText('이 기기가 가계부에 연결되었습니다.')).toBeVisible();
    expect(await readFirestoreCollection(request, 'households/' + householdId + '/devicePairings')).toEqual([]);
    expect(await readFirestoreCollection(request, 'households/' + householdId + '/members')).toHaveLength(1);

    await expectLinkedExpense(other, householdId, memberId, uid);
    expect(enrollments).toHaveLength(1);
    expect((await readExpenseDocuments(request))[0].fields?.privateFieldsV1).toEqual(original);
  } finally {
    await context.close();
  }
});

test('PWA 재설치 후 홈에서 안내를 한 번만 표시하고 초대 코드로 바로 연결한다', async ({ page, browser, request, baseURL }) => {
  const { owner, code, enrollments, trackEnrollment } = await issueDeviceInvitation(page, request);
  const context = await browser.newContext({
    baseURL, locale: 'ko-KR', timezoneId: 'Asia/Seoul', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
  });
  const other = await context.newPage();
  try {
    await observeIndexedDbOpens(other, true);
    other.on('request', trackEnrollment);
    // 에뮬레이터의 임시 가구에만 기기 연결이 필요한 방문 정책을 적용합니다.
    await other.route('**/syncDevicePrivacy', async route => {
      if (deviceAction(route.request()) !== 'visit') return route.continue();
      const response = await route.fetch();
      expect((await response.json()).result).toEqual({ action: 'visit', settled: true });
      await route.fulfill({ response, json: { result: { action: 'visit', deviceInbox: true, settled: false } } });
    });
    await other.goto('/');
    await other.getByRole('button', { name: '테스트 계정으로 로그인' }).click();
    const input = other.getByLabel('초대 코드', { exact: true });
    // Next.js가 화면 이동을 알리기 위해 두는 빈 알림 영역은 제외합니다.
    const alerts = other.getByRole('alert').filter({ hasText: /\S/ });
    await expect(input).toBeVisible();
    await expect(other.getByRole('main')).toHaveCount(1);
    await expect(other.getByRole('heading', { name: '가계부 다시 연결' })).toBeVisible();
    await expect(other.getByRole('link', { name: '설정 열기' })).toBeInViewport();
    await expect(alerts).toHaveCount(0);
    await expect(other.locator('.calendar-glass')).toHaveCount(0);
    await other.setViewportSize({ width: 320, height: 568 });
    await input.fill('bad');
    await other.getByRole('button', { name: '연결하기' }).click();
    await expect(alerts).toHaveText('초대 코드 8자리를 입력해 주세요.');
    expect(await other.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await input.fill(code);
    await expect(alerts).toHaveCount(0);
    await input.press('Enter');
    await expect(page.getByText('새 기기에 연결 승인을 보냈습니다.')).toBeVisible();
    await expect(other.getByTestId('calendar-day-' + seoulDate())).toBeVisible();
    await expect(input).toHaveCount(0);
    await expectLinkedExpense(other, owner.householdId, owner.memberId, owner.uid);
    expect(enrollments).toHaveLength(1);
  } finally {
    // 재접속 때 지출이 먼저 그려져도 진행 중인 방문 응답 검증을 마친 뒤 창을 닫습니다.
    await other.unrouteAll({ behavior: 'wait' });
    await context.close();
  }
});

for (const lostReply of [false, true]) {
  test('새 가구원은 승인 후 초대 코드 재입력 없이 가입하고 기존 지출을 읽는다' + (lostReply ? ' (가입 응답 유실)' : ''), async ({ page, browser, request, baseURL }) => {
    const { owner, code, enrollments, trackEnrollment } = await issueDeviceInvitation(page, request);
    const { householdId, original } = owner;
    const email = 'invited@household.test';
    const account = await createEmulatorAccount(request, email);
    const members = () => readFirestoreCollection(request, 'households/' + householdId + '/members');
    const context = await browser.newContext({ baseURL, locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
    try {
      const guest = await context.newPage();
      guest.on('request', trackEnrollment);
      let dropped = false;
      if (lostReply) {
        await guest.route('**/executeHouseholdCommand', async route => {
          const req = route.request();
          if (req.method() !== 'POST' || req.postDataJSON().data.command !== 'access.join-household-as-self.v1') {
            return route.continue();
          }
          // 서버에 한 번 반영한 뒤 브라우저에 전달할 응답만 끊습니다.
          const response = await route.fetch();
          expect(response.ok()).toBe(true);
          expect(dropped).toBe(false);
          dropped = true;
          await route.abort('connectionreset');
        });
      }
      await guest.goto('/?e2eEmail=' + encodeURIComponent(email));
      await guest.getByRole('button', { name: '테스트 계정으로 로그인' }).click();
      await guest.getByRole('button', { name: '초대 코드 입력하기' }).click();
      await guest.getByPlaceholder('5분 동안 유효한 초대 코드').fill(code);
      await guest.getByPlaceholder('내 이름').fill('새봄');
      await guest.getByRole('button', { name: '참여하기', exact: true }).click();

      await expect(guest.getByRole('status').filter({ hasText: '초대한 분이 승인하면' })).toBeVisible();
      await expect(page.getByText('가구원 가입 요청', { exact: true })).toBeVisible();
      await expect(page.getByText('새봄')).toBeVisible();
      await expect(guest.locator('.calendar-glass')).toHaveCount(0);
      expect(await members()).toHaveLength(1);
      expect(await executeHouseholdCommand(request, {
        idToken: account.idToken, command: 'access.resolve-signed-in-user.v1', payload: {},
      })).toMatchObject({ kind: 'first-visit-required' });

      await page.getByRole('button', { name: '승인', exact: true }).click();
      await expect(page.getByText('가입 요청을 승인했습니다.')).toBeVisible();
      expect(dropped).toBe(lostReply);
      await expect(guest.locator('.calendar-glass')).toHaveAttribute('aria-busy', 'false');
      await guest.getByTestId('calendar-day-' + seoulDate()).click();
      await expect(guest.getByTestId('expense-item').filter({ hasText: '세션 확인 서점' })).toContainText('12,720');
      const joined = await members();
      expect(joined).toHaveLength(2);
      const member = joined.find(doc => doc.fields?.linkedPrincipalUid?.stringValue === account.uid);
      expect(member?.fields?.displayName?.stringValue).toBe('새봄');

      await expectLinkedExpense(guest, householdId, documentId(member!), account.uid);
      expect(enrollments).toHaveLength(1);
      expect((await readExpenseDocuments(request))[0].fields?.privateFieldsV1).toEqual(original);
    } finally {
      await context.close();
    }
  });
}

test('기존 가구 키와 지출 암호문을 그대로 두고 로그인마다 새 세션에서 읽는다', async ({ page, request }) => {
  const { path, original, readHouse, house } = await createPilotExpense(page, request, 'session');
  const enrollments: Request[] = [];
  page.on('request', req => { if (deviceAction(req) === 'enroll') enrollments.push(req); });
  const sessions = new Set<string>();
  for (let login = 0; login < 2; login++) {
    if (login) await page.goto('about:blank');
    const fields = page.waitForResponse(response => {
      if (!response.url().endsWith('/executeHouseholdQuery') || response.request().method() !== 'POST') return false;
      const query = response.request().postDataJSON().data;
      return query.query === 'privacy.open-fields.v1' &&
        query.payload.items.some((item: { path: string }) => item.path === path);
    });
    const visited = page.waitForResponse(response => deviceAction(response.request()) === 'visit');
    await page.goto('/');
    const response = await fields;
    const payload = response.request().postDataJSON().data.payload;
    expect(payload.devicePublicKey).toEqual(expect.any(String));
    sessions.add(payload.devicePublicKey);
    const sent = payload.items.find((item: { path: string }) => item.path === path);
    expect(Buffer.from(sent.fields.amountInWon, 'base64')).toEqual(
      Buffer.from(original.mapValue!.fields!.amountInWon.stringValue!, 'base64').subarray(0, 16));
    const result = (await response.json()).result.result;
    expect(result).toMatchObject({ kind: 'succeeded', value: { sealedKeys: { version: 1 } } });
    expect(result.value).not.toHaveProperty('items');
    expect((await (await visited).json()).result).toEqual({ action: 'visit', settled: true });
    await page.getByTestId('calendar-day-' + seoulDate()).click();
    await expect(page.getByTestId('expense-item').filter({ hasText: '세션 확인 서점' })).toContainText('12,720');
  }
  expect(sessions.size).toBe(2);
  // 첫 화면의 기기 세션으로 검색과 통계를 읽을 때도 원문과 검색어는 전송하지 않습니다.
  const month = seoulDate().slice(0, 7);
  const pageResponse = (name: string, overview = false) => page.waitForResponse(response => {
    const req = response.request();
    if (!req.url().endsWith('/executeHouseholdQuery') || req.method() !== 'POST') return false;
    const { query, payload } = req.postDataJSON().data;
    return query === name && payload.transactionType === 'expense' && !!payload.overview === overview;
  });
  const checkDevicePage = async (response: Awaited<ReturnType<typeof pageResponse>>, reused = false) => {
    const data = response.request().postDataJSON().data;
    const { devicePublicKey, deviceFormat, gzipHeader, knownMonths, monthCache, overview, ...criteria } = data.payload;
    expect(devicePublicKey).toEqual(expect.any(String));
    expect(deviceFormat).toBe('compact-v1');
    expect(gzipHeader).toBe(true);
    expect(monthCache).toBe(true);
    if (overview !== undefined) expect(overview).toBe(true);
    expect(response.request().postData()).not.toContain('확인 서점');
    const packet = (await response.json()).result.result.value;
    const keyId = createHash('sha256').update(Buffer.from(devicePublicKey, 'base64')).digest('hex');
    const sealed = { version: 1, keyId, wrappedKey: expect.any(String), iv: expect.any(String), ciphertext: expect.any(String) };
    expect(packet).toEqual({ kind: 'compact', scanned: 1, nextAfterId: null,
      ...(criteria.startDate && { nextAfterDate: null }), sealedRows: sealed, sealedMonthKeys: sealed,
      months: { [month]: expect.stringMatching(/^[a-f0-9]{64}$/) }, reusedMonths: reused ? [month] : [] });
    expect(knownMonths).toEqual(reused ? packet.months : {});
    expect(packet).not.toHaveProperty('transactions');
    expect(JSON.stringify(packet)).not.toContain('세션 확인 서점');
    // 이전에 열어 둔 웹 버전의 요청은 기존 암호문과 봉인된 키를 계속 받습니다.
    const legacy = await request.post(response.url(), {
      headers: { authorization: response.request().headers().authorization },
      data: { data: { ...data, payload: { ...criteria, devicePublicKey } } },
    });
    const value = (await legacy.json()).result.result.value;
    expect(value).toMatchObject({ kind: 'device', scanned: 1, nextAfterId: null, sealedKeys: { version: 1 } });
    expect(value.transactions[0].fields.amountInWon).toBe(original.mapValue!.fields!.amountInWon.stringValue);
    expect(value.transactions[0].data).not.toHaveProperty('amountInWon');
    expect(JSON.stringify(value)).not.toContain('세션 확인 서점');
    return { devicePublicKey, digest: packet.months[month] as string };
  };
  const report = (operation: 'search' | 'statistics') => page.waitForResponse(response => {
    const req = response.request();
    if (!req.url().endsWith('/executeHouseholdQuery') || req.method() !== 'POST') return false;
    const { query, payload } = req.postDataJSON().data;
    return query === 'ledger.report-read-timing.v1' && payload.operation === operation;
  });
  const checkReport = async (response: Awaited<ReturnType<typeof report>>) => {
    const payload = response.request().postDataJSON().data.payload;
    expect(payload).toMatchObject({ result: 'success', source: 'device', pages: 1 });
    expect(payload.totalMs).toBeGreaterThanOrEqual(payload.readMs);
    expect(payload.totalMs).toBeGreaterThanOrEqual(payload.renderMs);
    expect(payload.requestMs).toBeGreaterThan(0);
    expect(JSON.stringify(payload)).not.toContain('서점');
    expect((await response.json()).result.result.value).toEqual({ recorded: true });
  };
  const searchReport = report('search');
  const searchPage = pageResponse('ledger.get-search-page.v1');
  await page.getByRole('button', { name: '검색', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '지출 검색' });
  await dialog.getByPlaceholder('지출처명, 메모, 카드명, 태그 검색').fill('확인 서점');
  await expect(dialog.getByText('1건 · 12,720원', { exact: true })).toBeVisible();
  const search = await checkDevicePage(await searchPage);
  expect(search.devicePublicKey).toBe(Array.from(sessions)[1]);
  await checkReport(await searchReport);
  await dialog.getByRole('button', { name: '닫기', exact: true }).click();
  const statsReport = report('statistics');
  const statsPage = pageResponse('ledger.get-range-page.v1', true);
  await page.getByRole('link', { name: '통계', exact: true }).click();
  await expect(page.getByLabel('총 지출', { exact: true })).toHaveText('12,720원');
  expect(await checkDevicePage(await statsPage, true)).toEqual(search);
  await checkReport(await statsReport);
  // 메모리와 기기 키를 잃은 뒤에도 같은 달의 암호문은 새 세션으로 봉인된 키로 읽습니다.
  const newSessionPage = pageResponse('ledger.get-range-page.v1', true);
  const restoredReport = report('statistics');
  await page.reload();
  await expect(page.getByLabel('총 지출', { exact: true })).toHaveText('12,720원');
  const restored = await checkDevicePage(await newSessionPage, true);
  expect(sessions.has(restored.devicePublicKey)).toBe(false);
  expect(restored.digest).toBe(search.digest);
  await checkReport(await restoredReport); // 캐시 인증 실패 후 원본을 다시 받은 경우 pages가 2가 됩니다.

  // 기기 저장소에는 월 암호문만 남습니다. 해당 사본만 비워 최초 조회도 검증합니다.
  const cached = await page.evaluate(({ month, digest }) => new Promise<boolean>((resolve, reject) => {
    const open = indexedDB.open('household-device-ledger');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('months', 'readwrite');
      const store = tx.objectStore('months');
      const read = store.get('current');
      store.clear();
      tx.onabort = () => reject(tx.error);
      tx.oncomplete = () => {
        const saved = read.result;
        const entry = saved?.entries instanceof Map && saved.entries.get('expense/' + month);
        resolve(!!entry && Object.keys(saved).sort().join() === 'entries,owner'
          && Object.keys(entry).sort().join() === 'ciphertext,digest,iv,month'
          && entry.month === month && entry.digest === digest
          && entry.iv instanceof Uint8Array && entry.iv.length === 12
          && entry.ciphertext instanceof ArrayBuffer && entry.ciphertext.byteLength > 16
          && !new TextDecoder().decode(entry.ciphertext).includes('세션 확인 서점'));
      };
      db.close();
    };
  }), { month, digest: search.digest });
  expect(cached).toBe(true);

  // 상세 요청만 보류해 합계와 비중이 먼저 보이고, 클릭 없이 이미 상세 요청이 시작됐는지 확인합니다.
  let release!: () => void;
  let requested = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/executeHouseholdQuery', async route => {
    const req = route.request();
    const data = req.method() === 'POST' ? req.postDataJSON().data : undefined;
    if (data?.query === 'ledger.get-range-page.v1' && data.payload.transactionType === 'expense' && !data.payload.overview) {
      requested = true;
      await gate;
    }
    await route.continue();
  });
  const overviewPage = pageResponse('ledger.get-range-page.v1', true);
  const detailsPage = pageResponse('ledger.get-range-page.v1');
  const detail = page.getByRole('dialog', { name: '식비 지출 내역' });
  let overview;
  try {
    await page.reload();
    await expect(page.getByLabel('총 지출', { exact: true })).toHaveText('12,720원');
    overview = await checkDevicePage(await overviewPage);
    expect(overview.digest).toBe(search.digest);
    expect(overview.devicePublicKey).not.toBe(restored.devicePublicKey);
    await expect.poll(() => requested).toBe(true);
    await page.getByRole('button', { name: /식비.*12,720원.*100%/ }).click();
    await detail.getByRole('button', { name: /년 .*월/ }).click();
    await expect(detail.getByRole('status')).toHaveText('상세 내역을 불러오는 중입니다.');
    await expect(detail.getByText('세션 확인 서점', { exact: true })).toHaveCount(0);
  } finally {
    release();
  }
  expect(await checkDevicePage(await detailsPage)).toEqual(overview);
  await expect(detail.getByRole('button', { name: /세션 확인 서점/ })).toContainText('12,720원');
  const after = await readHouse();
  expect(after.encryptedHouseholdKey).toEqual(house.encryptedHouseholdKey);
  expect(after).not.toHaveProperty('devicePilotKey');
  expect((await readExpenseDocuments(request))[0].fields?.privateFieldsV1).toEqual(original);
  expect(enrollments).toHaveLength(0);
});

test('미접속 3일의 자산 변동은 날짜별 확정 기록만 읽고 별도 마감을 요청하지 않는다', async ({ page, request }) => {
  await resetTestAccount();
  await commitFixture(request, [
    { path: 'operations/householdPrivacy', value: { version: 1, encryptNewHouseholds: true } },
  ]);
  const scope = await createHouseholdThroughUi(page);
  const { householdId } = scope;
  const root = 'households/' + householdId;
  const month = new Date(seoulDate().slice(0, 7) + '-01T00:00:00Z');
  month.setUTCMonth(month.getUTCMonth() - 1);
  const dates = ['01', '02', '03'].map(day => month.toISOString().slice(0, 7) + '-' + day);
  await page.evaluate(() => localStorage.removeItem('household-account.signed-in-membership.v1'));
  await page.goto('about:blank');
  const house = (await readFirestoreCollection(request, 'households')).find(doc => documentId(doc) === householdId)!;
  await writeFirestoreFixture(request, root, { ...house.fields, devicePilot: { booleanValue: true } });
  await writeFirestoreFixture(request, 'operations/devicePrivacyPilot', {
    householdId: { stringValue: householdId }, version: { integerValue: '1' },
    enabledAt: { timestampValue: month.toISOString() },
  });
  for (let index = 0; index < dates.length; index++) {
    const date = dates[index];
    // 접속 없이 잔액이 바뀐 날과 그대로인 날을 모두 거칩니다.
    if (index < 2) await executeHouseholdCommand(request, { ...scope, readModelVersion: 'privateFieldsV1', command: 'portfolio.create-asset.v1',
      payload: { asset: { name: '예금 ' + index, type: 'savings', owner: '가구', ownerRef: { kind: 'household' },
        currency: 'KRW', currentBalance: index === 0 ? 100_000 : 50_000, isActive: true, order: index + 1 } } });
    if (index > 0) {
      // 실제 예약일 간격을 압축해도 앞선 갱신의 중복 실행 제한은 그대로 지킵니다.
      const cooldown = (await documents(request, root + '/operationLocks'))
        .find(row => String(row.id).startsWith('market-refresh-cooldown-'));
      const nextAllowedAt = Date.parse(String(cooldown?.nextAllowedAt));
      expect(Number.isFinite(nextAllowedAt)).toBe(true);
      await expect.poll(() => Date.now(), { timeout: 35_000 }).toBeGreaterThanOrEqual(nextAllowedAt);
    }
    await runScheduled('assetValuationDaily', date + 'T23:55:00+09:00', []);
  }
  const history = await documents(request, root + '/assetSnapshots');
  expect(history.map(row => row.localDate).sort()).toEqual(dates);
  for (const row of history) {
    expect(row).toMatchObject({ finalized: true, privateFieldsV1: { total: expect.any(String) } });
    expect(row).not.toHaveProperty('total');
  }
  expect(await documents(request, root + '/deviceAssetClosings')).toEqual([]);
  const actions: string[] = [];
  const fetched = new Set<string>();
  // 첫 화면을 그린 뒤에 방문 처리가 시작되므로 차트 표시와 별도로 응답을 기다립니다.
  const visit = page.waitForResponse(res => deviceAction(res.request()) === 'visit');
  page.on('request', req => {
    if (req.method() !== 'POST') return;
    if (req.url().endsWith('/syncDevicePrivacy')) actions.push(req.postDataJSON().data.action);
    if (!req.url().endsWith('/executeHouseholdQuery')) return;
    const { query, payload } = req.postDataJSON().data;
    if (query !== 'privacy.open-fields.v1' || !payload.devicePublicKey) return;
    for (const item of payload.items) if (item.path.startsWith(root + '/assetSnapshots/')) fetched.add(item.path);
  });
  await page.goto('/assets/stats');
  const chart = page.locator('section').filter({ has: page.getByRole('heading', { name: '자산 변동 차트' }) }).last();
  await chart.getByRole('button', { name: '이전 변동 기간' }).click();
  await chart.getByRole('button', { name: '일별 자산 변동' }).click();
  await expect(chart.getByRole('table').getByText('+50,000원', { exact: true })).toBeVisible();
  expect(Array.from(fetched).sort()).toEqual(dates.map(date => root + '/assetSnapshots/' + date));
  expect((await (await visit).json()).result).toEqual({ action: 'visit', settled: true });
  expect(actions).toEqual(['visit']);
  expect(await documents(request, root + '/assetSnapshots')).toEqual(history);
});

test('보호 가구는 예약 작업에서 확정한 배당금과 연간 집계를 자산 통계에서 읽는다', async ({ page, request }) => {
  await resetTestAccount();
  await commitFixture(request, [
    { path: 'operations/householdPrivacy', value: { version: 1, encryptNewHouseholds: true } },
  ]);
  const { householdId } = await createHouseholdThroughUi(page);
  const year = seoulDate().slice(0, 4);
  const recordDate = `${year}-01-02`;
  const paymentDate = `${year}-01-09`;
  // 과거 공시와 기준일 보유 이력만 제공하고 금액 산정과 암호화는 실제 예약 함수에 맡깁니다.
  await commitFixture(request, [
    { path: 'dividend_events/archived-etf', value: {
      householdId, eventId: 'archived-etf', sourceAssetIds: ['archived'], status: 'announced', aggregateVersion: 1,
      stockCode: '069500', stockName: '배당 ETF', recordDate, paymentDate, perShareAmount: 120,
    } },
    { path: `households/${householdId}/assets/archived/positionHistory/record`, value: {
      householdId, assetId: 'archived', positionId: 'etf', instrument: { code: '069500', market: 'KRX' },
      snapshotDate: recordDate, observedAt: `${recordDate}T00:00:00Z`, sourceVersion: '1', quantity: 11,
    } },
  ]);
  await runScheduled('dividendHourly', `${paymentDate}T19:00:00+09:00`);
  const [event] = await documents(request, 'dividend_events');
  const [annual] = await documents(request, 'dividend_snapshots');
  expect(event).toMatchObject({ status: 'paid', privateFieldsV1: { totalAmount: expect.any(String) } });
  expect(annual).toMatchObject({ privateFieldsV1: { monthlyData: expect.any(String), events: expect.any(String) } });
  expect(event).not.toHaveProperty('totalAmount');
  expect(annual).not.toHaveProperty('monthlyData');
  await page.goto('/assets/stats');
  const total = page.getByTestId('annual-dividend');
  await expect(total).toHaveText('1,320원');
  await page.getByRole('button', { name: '이전 배당 연도' }).click();
  await expect(total).toHaveText('데이터 없음');
  await page.getByRole('button', { name: '다음 배당 연도' }).click();
  await expect(total).toHaveText('1,320원');
});

test('신규 보호 가구의 지출을 암호문으로 저장하고 가구원만 다시 읽고 수정할 수 있다', async ({ page, request }) => {
  await resetTestAccount();
  await commitFixture(request, [
    { path: 'operations/householdPrivacy', value: { version: 1, encryptNewHouseholds: true } },
  ]);
  const actor = await createHouseholdThroughUi(page);
  const { householdId, idToken } = actor;
  const add = await openAddTransaction(page);
  await add.getByPlaceholder('가맹점명을 입력하세요').fill('가상 비공개 서점');
  await add.locator('input[type="number"]').fill('34721');
  await add.locator('input[type="date"]').fill(seoulDate());
  await add.getByPlaceholder('메모를 입력하세요').fill('보관할 기록');
  await add.getByRole('button', { name: '식비', exact: true }).click();
  await add.getByRole('button', { name: '추가', exact: true }).click();
  await expect.poll(() => readExpenseDocuments(request)).toHaveLength(1);
  const [stored] = await readExpenseDocuments(request);
  const id = documentId(stored);
  const path = 'households/' + householdId + '/ledgerTransactions/' + id;
  const fields = Object.fromEntries(Object.entries(stored.fields?.privateFieldsV1?.mapValue?.fields ?? {})
    .map(([key, value]) => [key, value.stringValue]));
  for (const key of ['merchant', 'amountInWon', 'memo']) {
    expect(fields[key]).toEqual(expect.any(String));
    expect(stored.fields).not.toHaveProperty(key);
  }
  expect(JSON.stringify(stored)).not.toMatch(/가상 비공개 서점|보관할 기록|"integerValue":"34721"/);
  // 저장 직후 실시간 구독도 같은 지출을 복호화합니다. 이전 문서를 닫고 새 홈의 응답만 검사합니다.
  await page.goto('about:blank');
  const opened = page.waitForResponse(response => {
    if (!response.url().endsWith('/executeHouseholdQuery') || response.request().method() !== 'POST') return false;
    const query = response.request().postDataJSON().data;
    return query.query === 'privacy.open-fields.v1'
      && query.payload.items.some((item: { path: string }) => item.path === path);
  });
  await page.goto('/');
  expect((await (await opened).json()).result.result.kind).toBe('succeeded');
  await page.getByTestId('calendar-day-' + seoulDate()).click();
  await expect(page.getByTestId('expense-item').filter({ hasText: '가상 비공개 서점' })).toContainText('34,721');

  const outsider = await createEmulatorAccount(request, 'nonmember@household.test');
  const denied = await callEmulatorFunction(request, 'executeHouseholdQuery', {
    contractVersion: 'household-query.v1', queryId: 'outside', householdId, query: 'privacy.open-fields.v1',
    payload: { items: [{ path, fields }] },
  }, outsider.idToken);
  expect(denied).toMatchObject({ result: { kind: 'rejected', error: { code: 'FORBIDDEN' } } });
  const legacy = await callEmulatorFunction(request, 'executeHouseholdCommand', {
    contractVersion: 'household-command.v1', commandId: 'old-web', idempotencyKey: 'old-web', householdId,
    command: 'ledger.update-transaction.v1', payload: { transactionId: id, expectedVersion: 1, patch: { amountInWon: 500 } },
  }, idToken);
  expect(legacy).toMatchObject({ result: { kind: 'rejected', error: { code: 'UPDATE_REQUIRED' } } });

  const edit = await openExpenseEdit(page, id);
  await expect(edit.getByPlaceholder('메모를 입력하세요')).toHaveValue('보관할 기록');
  await edit.getByPlaceholder('메모를 입력하세요').fill('수정한 기록');
  await edit.getByRole('button', { name: '저장', exact: true }).click();
  await expect.poll(async () => (await readExpenseDocuments(request))[0].fields?.aggregateVersion?.integerValue).toBe('2');
  const [updated] = await readExpenseDocuments(request);
  expect(updated.fields?.privateFieldsV1?.mapValue?.fields?.memo?.stringValue).not.toBe(fields.memo);
  expect(JSON.stringify(updated)).not.toMatch(/가상 비공개 서점|수정한 기록|"integerValue":"34721"/);

  // 이번 달 홈 구독 및 인접 월 미리 읽기와 구별하도록 두 달 전 승인으로 만듭니다.
  const registration = await callEmulatorFunction(request, 'executeHouseholdCommand', {
    contractVersion: 'household-command.v1', commandId: 'register-samsung', idempotencyKey: 'register-samsung',
    householdId, readModelVersion: 'privateFieldsV1', command: 'payment-configuration.register-card.v1',
    payload: { card: { cardLabel: '삼성', cardLastFour: '1234' } },
  }, idToken);
  expect(registration).toMatchObject({ result: { kind: 'succeeded' } });
  const date = seoulDate(-2);
  const source = rawNotification({ date });
  const capture = await submitRaw(request, actor, {
    ...source, packageName: 'com.samsung.android.messaging',
    notification: {
      postedAt: source.notification.postedAt, title: '삼성카드 승인안내',
      text: samsungMessage(93200).replace(/\d{2}\/\d{2}/, date.slice(5).replace('-', '/')),
    },
  });
  expect(capture.transactionResult.kind).toBe('created');
  const pastPath = `households/${householdId}/ledgerTransactions/${capture.transactionResult.transactionId}`;
  const reads: Request[] = [];
  page.on('request', req => {
    if (!req.url().endsWith('/executeHouseholdQuery') || req.method() !== 'POST') return;
    const query = req.postDataJSON().data;
    if (query.query === 'ledger.get-search-page.v1' || (query.query === 'privacy.open-fields.v1'
      && query.payload.items.some((item: { path: string }) => item.path === pastPath))) reads.push(req);
  });
  await page.goto('/');
  await expect(page.locator('.calendar-glass')).toHaveAttribute('aria-busy', 'false');
  expect(reads).toHaveLength(0);
  await page.getByRole('button', { name: '검색', exact: true }).click();
  const search = page.getByRole('dialog', { name: '지출 검색' });
  const input = search.getByPlaceholder('지출처명, 메모, 카드명, 태그 검색');
  await input.fill('삼성(');
  await expect(search.getByText('1건 · 93,200원', { exact: true })).toBeVisible();
  await expect(search.getByText('테스트 주유소', { exact: true })).toBeVisible();
  await input.fill('수정한 기록');
  await expect(search.getByText('1건 · 34,721원', { exact: true })).toBeVisible();
  await expect(search.getByText('가상 비공개 서점', { exact: true })).toBeVisible();
  expect(reads.map(req => req.postDataJSON().data)).toEqual([{
    contractVersion: 'household-query.v1', queryId: expect.any(String), householdId,
    query: 'ledger.get-search-page.v1', payload: { transactionType: 'expense' },
  }]);
  const response = await reads[0].response();
  expect(response).not.toBeNull();
  const result = (await response!.json()).result.result;
  expect(result).toMatchObject({ kind: 'succeeded', value: { kind: 'ready', nextAfterId: null } });
  expect(result.value.transactions.map((row: { id: string }) => row.id).sort())
    .toEqual([id, capture.transactionResult.transactionId].sort());
  expect(JSON.stringify(result)).not.toContain('privateFieldsV1');

  const period = page.waitForResponse(response => {
    if (!response.url().endsWith('/executeHouseholdQuery') || response.request().method() !== 'POST') return false;
    const query = response.request().postDataJSON().data;
    return query.query === 'ledger.get-range-page.v1' && query.payload.transactionType === 'expense';
  });
  await page.goto('/stats');
  await expect(page.getByLabel('총 지출', { exact: true })).toHaveText('127,921원');
  const rangeResponse = await period;
  expect((await rangeResponse.json()).result.result).toMatchObject({
    kind: 'succeeded', value: { kind: 'ready', nextAfterDate: null, nextAfterId: null, scanned: 2 },
  });
  const outsideRange = await callEmulatorFunction(request, 'executeHouseholdQuery',
    rangeResponse.request().postDataJSON().data, outsider.idToken);
  expect(outsideRange).toMatchObject({ result: { kind: 'rejected', error: { code: 'FORBIDDEN' } } });
});
