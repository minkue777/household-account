import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { callEmulatorFunction, createEmulatorAccount, createHouseholdThroughUi, executeHouseholdCommand, resetTestAccount, signInTestAccount } from './emulator';
import { documents, fixture, runScheduled, setEmulatorAdminClaims } from './portfolio-helpers';

test.beforeEach(async () => { await resetTestAccount(); });

test('[ADM-005][ADM-006] 암호화 가구의 사용자별 접속과 앱 버전은 가입한 관리자에게만 보인다', async ({ page, request, browser }) => {
  await fixture(request, 'operations/householdPrivacy', { version: 1, encryptNewHouseholds: true });
  const visit = page.waitForResponse(response => response.url().endsWith('/executeHouseholdCommand')
    && response.request().postDataJSON()?.data?.command === 'access.record-app-visit.v1');
  const scope = await createHouseholdThroughUi(page, '하늘네', '가입한 사용자');
  expect((await (await visit).json()).result.result.kind).toBe('succeeded');
  const commandId = randomUUID();
  const registration = await callEmulatorFunction(request, 'executeHouseholdCommand', {
    contractVersion: 'household-command.v1', readModelVersion: 'privateFieldsV1',
    commandId, idempotencyKey: commandId, householdId: scope.householdId, command: 'notifications.register-endpoint.v1',
    payload: { fid: `android-${randomUUID()}`, platform: 'android', deviceInfo: { appVersion: '2.1.5' } },
  }, scope.idToken);
  expect(registration).toMatchObject({ result: { kind: 'succeeded' } });

  const email = 'outside-admin@household.test';
  const other = await createEmulatorAccount(request, email);
  await setEmulatorAdminClaims(other.uid);
  const external = await signInTestAccount(request, email);
  const overview = await callEmulatorFunction(request, 'executeAdminAccess', {
    contractVersion: 'admin-access.v1', operation: 'get-dashboard-overview', requestId: 'overview',
    idempotencyKey: 'overview', payload: {},
  }, external.idToken);
  expect(overview).toMatchObject({ result: { kind: 'succeeded', value: { households: [
    { name: '하늘네', protectedHome: true, members: [], totalAccessCount: 1, lastAccessAt: expect.any(String) },
  ] } } });
  expect(JSON.stringify(overview)).not.toContain('가입한 사용자');

  await setEmulatorAdminClaims(scope.uid);
  const admin = await browser.newPage({ baseURL: new URL(page.url()).origin });
  try {
    await admin.goto('/');
    await admin.getByRole('button', { name: '테스트 계정으로 로그인' }).click();
    await expect(admin.locator('.calendar-glass')).toHaveAttribute('aria-busy', 'false');
    await admin.goto('/admin');
    const row = admin.getByRole('row').filter({ hasText: '가입한 사용자' });
    await expect(row).toContainText('하늘네');
    await expect(row).toContainText('v2.1.5');
    await expect(row.getByRole('cell').nth(4)).toHaveText(/^[1-9][0-9,]*회$/);
    const card = admin.locator('article').filter({ hasText: '하늘네' });
    await expect(card).toContainText('가입한 사용자');
    await expect(card.getByRole('button', { name: /키 복사|가계부 열기|관리/ })).toHaveCount(0);

    // APK 업데이트 뒤 알림 재등록이 없어도 접속 기록만으로 두 목록 모두 갱신합니다.
    const visitId = `app-visit-${randomUUID()}`;
    await executeHouseholdCommand(request, {
      ...scope, command: 'access.record-app-visit.v1', commandId: visitId, readModelVersion: 'privateFieldsV1',
      payload: { visitId, platform: 'android', androidAppVersion: '2.1.9' },
    });
    await admin.getByRole('button', { name: '새로고침', exact: true }).click();
    await expect(row).toContainText('v2.1.9');
    await expect(row).not.toContainText('v2.1.5');
    await expect(card).toContainText('v2.1.9');
  } finally {
    await admin.close();
  }
});

test('[AST-006][ADM-001][ADM-002][ADM-004][ADM-005][EXT-001][EXT-002][EXT-004] 관리자 권한은 실제 token으로 검증하고 비용·삭제 자산 복구·가구 조회 전용 화면까지 연결된다', async ({ page, browser, request }, testInfo) => {
  const scope = await createHouseholdThroughUi(page, '관리 대상 가구');
  // 앱과 같은 등록 명령을 거쳐 설치 버전 갱신과 복수 기기의 표시를 검사합니다.
  const phoneFid = `admin-version-phone-${randomUUID()}`;
  for (const [fid, platform, appVersion] of [
    [phoneFid, 'android', '2.0.11'], [phoneFid, 'android', '2.0.12'],
    [`admin-version-tablet-${randomUUID()}`, 'android', '1.2.17'],
    [`admin-version-other-${randomUUID()}`, 'android', '2.0.12'],
    [`admin-version-web-${randomUUID()}`, 'ios-pwa', 'web-version'],
  ]) {
    await executeHouseholdCommand(request, { ...scope, command: 'notifications.register-endpoint.v1',
      payload: { fid, platform, deviceInfo: { appVersion } } });
  }
  const registeredEndpoints = (await documents(request, 'notificationEndpoints'))
    .filter(row => row.householdId === scope.householdId && row.memberId === scope.memberId && row.platform === 'android');
  const latestVersionConfirmation = registeredEndpoints.filter(row => (row.deviceInfo as { appVersion: string }).appVersion === '2.0.12')
    .map(row => row.lastConfirmedAt as string).sort().at(-1)!;
  const created = await executeHouseholdCommand<{ assetId: string }>(request, { ...scope, command: 'portfolio.create-asset.v1', payload: { asset: { name: '복구할 예금', type: 'savings', owner: '가구', ownerRef: { kind: 'household' }, currency: 'KRW', currentBalance: 25_000, isActive: true, order: 1 } } });
  await executeHouseholdCommand(request, { ...scope, command: 'portfolio.delete-asset.v1', payload: { assetId: created.assetId, expectedVersion: 1 } });
  const id = `e2e-admin-${randomUUID()}`;
  const denied = await callEmulatorFunction<{ result: { kind: string; error: { code: string } } }>(request, 'executeAdminAccess', {
    contractVersion: 'admin-access.v1', requestId: id, idempotencyKey: id,
    operation: 'list-deleted-assets', payload: { householdId: scope.householdId },
  }, scope.idToken);
  expect(denied.result).toMatchObject({ kind: 'rejected', error: { code: 'ADMIN_CAPABILITY_REQUIRED' } });
  for (const operation of ['get-dashboard-overview', 'get-function-latency']) {
    const response = await callEmulatorFunction<{ result: { kind: string; error: { code: string } } }>(request, 'executeAdminAccess', {
      contractVersion: 'admin-access.v1', requestId: id, idempotencyKey: id, operation, payload: {},
    }, scope.idToken);
    expect(response.result).toMatchObject({ kind: 'rejected', error: { code: 'ADMIN_CAPABILITY_REQUIRED' } });
  }
  await page.goto('/admin');
  await expect(page.getByRole('heading', { name: '접근 권한 없음', exact: true })).toBeVisible();

  const now = new Date().toISOString();
  const month = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit' }).format(new Date()).slice(0, 7);
  // Cloud Billing의 최신 성공 스냅샷만 준비합니다. BigQuery 집계 자체는 이 UI E2E 범위가 아닙니다.
  await fixture(request, 'operations/runtime/billingCostSnapshots/current', {
    schemaVersion: 1, status: 'available', billingMonth: month, currency: 'KRW',
    monthToDateAmount: 12_345, estimatedMonthEndAmount: 23_456, calculatedAt: now, dataUpdatedAt: now,
    serviceAmounts: [{ serviceId: 'app-engine', serviceName: 'App Engine', amount: 12_345 }],
  });
  const staleId = 'asset-automation-daily:old';
  const openedAt = new Date(Date.now() - 6 * 86400000).toISOString();
  const staleIncident = {
    incidentId: 'e2e-stale-alarm', occurrenceId: staleId, reason: 'MISSING', state: 'OPEN', openedAt,
    alertOpenCount: 1, alertResolveCount: 0,
  };
  await fixture(request, `operations/runtime/scheduledJobIncidents/${staleId}`, staleIncident);
  // Cloud Logging의 원시 HTTP 응답만 준비합니다. 실제 reader의 파싱·재시도
  // 중복 제거·통계 집계·callable 응답·화면 포맷은 대체하지 않습니다.
  const latencyEntry = (correlationId: string, secondsAgo: number, elapsedMs: number | string, status = 'succeeded') => ({
    timestamp: new Date(Date.parse(now) - secondsAgo * 1_000).toISOString(),
    jsonPayload: { message: 'interactive-latency', schemaVersion: 'interactive-latency.v1', stage: 'total',
      endpoint: 'executeHouseholdCommand', operation: 'ledger.update-transaction.v1', correlationId, elapsedMs, status },
  });
  const iosEntry = (correlationId: string, secondsAgo: number, status: string) => {
    const entry = latencyEntry(correlationId, secondsAgo, 100, status);
    return { ...entry, jsonPayload: { ...entry.jsonPayload,
      endpoint: 'addExpenseFromMessage', operation: 'payment-capture.submit-ios-shortcut-message.v1' } };
  };
  await fixture(request, 'e2eGoogleCloudTransport/interactiveLatency', { entries: [
    latencyEntry('e2e-edit-a', 180, 9_000, 'failed'),
    latencyEntry('e2e-edit-a', 120, 1_000),
    latencyEntry('e2e-edit-b', 60, 3_000),
    latencyEntry('e2e-invalid-duration', 30, '60000'),
    iosEntry('e2e-card-mismatch', 90, 'rejected'),
  ] });
  await setEmulatorAdminClaims(scope.uid);
  const householdName = String((await documents(request, 'households')).find(x => x.id === scope.householdId)!.name);
  const context = await browser.newContext({ baseURL: new URL(page.url()).origin, locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
  try {
    const admin = await context.newPage();
    await admin.goto('/');
    await admin.getByRole('button', { name: '테스트 계정으로 로그인' }).click();
    await expect(admin.locator('.calendar-glass')).toHaveAttribute('aria-busy', 'false');
    let releaseLatency!: () => void;
    const latencyGate = new Promise<void>(resolve => { releaseLatency = resolve; });
    // 실제 인증·reader 응답은 유지하고 첫 통계 응답의 전달 순서만 제어합니다.
    await admin.route('**/executeAdminAccess', async route => {
      if (route.request().method() !== 'POST'
        || route.request().postDataJSON()?.data?.operation !== 'get-function-latency') {
        await route.continue();
        return;
      }
      const response = await route.fetch();
      await latencyGate;
      await route.fulfill({ response });
    });
    try {
      const overviewResponse = admin.waitForResponse(response => response.url().endsWith('/executeAdminAccess')
        && response.request().method() === 'POST'
        && response.request().postDataJSON()?.data?.operation === 'get-dashboard-overview');
      await admin.goto('/admin');
      const overview = (await (await overviewResponse).json()).result.result;
      expect(overview.kind).toBe('succeeded');
      const versionMember = overview.value.households.find((row: { householdId: string }) => row.householdId === scope.householdId)
        .members.find((row: { memberId: string }) => row.memberId === scope.memberId);
      expect(versionMember.androidAppVersions).toHaveLength(2);
      expect(versionMember.androidAppVersions).toEqual(expect.arrayContaining([
        { version: '2.0.12', lastConfirmedAt: latestVersionConfirmation },
        { version: '1.2.17', lastConfirmedAt: expect.any(String) },
      ]));
      expect(JSON.stringify(versionMember)).not.toContain(phoneFid);
      const userRow = admin.getByRole('row').filter({ has: admin.getByText(versionMember.displayName, { exact: true }) });
      await expect(userRow.getByText('v2.0.12', { exact: true })).toBeVisible();
      await expect(userRow.getByText('v1.2.17', { exact: true })).toHaveCount(0);
      await expect(userRow.locator(`time[datetime="${latestVersionConfirmation}"]`)).toBeVisible();
      await expect(userRow.getByText('v2.0.11', { exact: true })).toHaveCount(0);
      await expect(userRow.getByText('vweb-version', { exact: true })).toHaveCount(0);
      await expect(admin.getByText('처리 시간 통계를 불러오는 중입니다.', { exact: true })).toBeVisible();
      await expect(admin.getByText('12,345원', { exact: true }).first()).toBeVisible();
      const readyHousehold = admin.locator('article').filter({ has: admin.getByRole('heading', { name: householdName, exact: true }) });
      await expect(readyHousehold.getByText('v2.0.12', { exact: true })).toBeVisible();
      await expect(readyHousehold.getByText('v1.2.17', { exact: true })).toHaveCount(0);
      await readyHousehold.getByRole('button', { name: '관리', exact: true }).click();
      await expect(readyHousehold.getByText(/^복구할 예금 · v/)).toBeVisible();
      await readyHousehold.getByRole('button', { name: '닫기', exact: true }).click();
      await expect(admin.getByRole('row').filter({ hasText: 'ledger.update-transaction.v1' })).toHaveCount(0);
    } finally { releaseLatency(); }
    await expect(admin.getByText('처리 시간 통계를 불러오는 중입니다.', { exact: true })).toHaveCount(0);
    await expect(admin.getByRole('row').filter({ hasText: 'ledger.update-transaction.v1' })).toHaveCount(1);
    await admin.unroute('**/executeAdminAccess');
    await expect(admin.getByRole('heading', { name: 'Household Operations', exact: true })).toBeVisible();
    await expect(admin.getByText('12,345원', { exact: true }).first()).toBeVisible();
    await expect(admin.getByText('23,456원', { exact: true })).toBeVisible();
    await expect(admin.getByText('App Engine', { exact: true })).toBeVisible();
    await expect(admin.getByRole('table', { name: /과금 항목/ })).toHaveCount(0);
    await expect(admin.getByText(staleId, { exact: true })).toBeVisible();
    // 실제 예약 작업 writer가 완료 이력과 최신 상태 요약을 함께 기록합니다.
    await runScheduled('assetAutomationDaily', now);
    expect((await documents(request, 'operations/runtime/scheduledJobStatuses'))
      .find(x => x.id === 'asset-automation-daily')).toMatchObject({
      latestRun: { status: 'COMPLETE', scheduledFor: now },
      latestSuccessfulRun: { status: 'COMPLETE', scheduledFor: now },
    });
    // 과거 OPEN 기록이 남아 있어도 실제 callable이 완료 요약으로 복구를 판정해야 합니다.
    await fixture(request, `operations/runtime/scheduledJobIncidents/${staleId}`, staleIncident);
    await admin.getByRole('button', { name: '새로고침', exact: true }).click();
    await expect(admin.getByText(staleId, { exact: true })).toHaveCount(0);
    expect((await documents(request, 'operations/runtime/scheduledJobIncidents'))
      .find(x => x.id === staleId)).toMatchObject({ state: 'OPEN' });

    await expect(admin.getByRole('heading', { name: '사용자 체감·서버 처리 시간', exact: true })).toBeVisible();
    const latency = admin.getByRole('row').filter({ hasText: 'ledger.update-transaction.v1' });
    await expect(latency).toHaveCount(1);
    await expect(latency.getByRole('cell').nth(1)).toContainText('지출·수입 수정');
    await expect(latency.getByRole('cell').nth(3)).toHaveText('2');
    await expect(latency.getByRole('cell').nth(4)).toHaveText('2');
    await expect(latency.getByRole('cell').nth(5)).toHaveText('0');
    await expect(latency.getByRole('cell').nth(6)).toHaveText('0');
    await expect(latency.getByRole('cell').nth(7)).toHaveText('2.000초');
    await expect(latency.getByRole('cell').nth(8)).toHaveText('3.000초');
    await expect(latency.getByRole('cell').nth(9)).toHaveText('3.000초');
    const iosLatency = admin.getByRole('row').filter({ hasText: 'payment-capture.submit-ios-shortcut-message.v1' });
    await expect(iosLatency.getByRole('cell').nth(3)).toHaveText('1');
    await expect(iosLatency.getByRole('cell').nth(4)).toHaveText('0');
    await expect(iosLatency.getByRole('cell').nth(5)).toHaveText('1');
    await expect(iosLatency.getByRole('cell').nth(6)).toHaveText('0');
    await expect(iosLatency.getByRole('cell').nth(6)).not.toHaveClass(/text-amber-300/);
    await fixture(request, 'e2eGoogleCloudTransport/interactiveLatency', { entries: [
      iosEntry('e2e-accepted', 120, 'succeeded'),
      iosEntry('e2e-card-mismatch', 90, 'rejected'),
      iosEntry('e2e-server-error', 60, 'failed'),
    ] });
    await admin.getByRole('button', { name: '새로고침', exact: true }).click();
    await expect(iosLatency.getByRole('cell').nth(3)).toHaveText('3');
    await expect(iosLatency.getByRole('cell').nth(4)).toHaveText('1');
    await expect(iosLatency.getByRole('cell').nth(5)).toHaveText('1');
    await expect(iosLatency.getByRole('cell').nth(6)).toHaveText('1');
    await expect(iosLatency.getByRole('cell').nth(6)).toHaveClass(/text-amber-300/);
    const loggingRequest = (await documents(request, 'e2eGoogleCloudTransport')).find(x => x.id === 'lastLoggingRequest')!;
    expect(loggingRequest).toMatchObject({ resourceNames: ['projects/demo-household-account-e2e'], orderBy: 'timestamp desc', pageSize: 250 });
    expect(String(loggingRequest.filter)).toMatch(/^timestamp>="[^"]+" AND timestamp<="[^"]+" AND jsonPayload.message="interactive-latency" AND jsonPayload.schemaVersion="interactive-latency.v1" AND jsonPayload.stage="total"$/);
    const household = admin.locator('article').filter({ has: admin.getByRole('heading', { name: householdName, exact: true }) });
    await household.getByRole('button', { name: '관리', exact: true }).click();
    const deleted = household.locator('div').filter({ has: admin.getByText(/^복구할 예금 · v/) }).last();
    await deleted.getByRole('button', { name: '복구', exact: true }).click();
    const reason = admin.getByRole('dialog').filter({ hasText: '복구' });
    await reason.getByRole('textbox').fill('E2E 오삭제 복구');
    await reason.getByRole('button', { name: '복구', exact: true }).click();
    await expect.poll(async () => (await documents(request, `households/${scope.householdId}/assets`)).find(x => x.id === created.assetId)?.lifecycleState).toBe('active');
    await admin.addInitScript(() => {
      const observation = { loadingFrames: 0, brandFrames: 0 };
      Object.assign(window, { adminStartupObservation: observation });
      const observe = () => {
        const startup = document.querySelector('[data-startup-screen]');
        if (startup) {
          observation.loadingFrames += 1;
          if (Array.from(startup.querySelectorAll('.startup-brand, .startup-dots')).some(element => {
            const style = getComputedStyle(element);
            return style.display !== 'none' && style.visibility !== 'hidden' && element.getBoundingClientRect().height > 0;
          })) observation.brandFrames += 1;
        }
        if (startup || observation.loadingFrames === 0) requestAnimationFrame(observe);
      };
      requestAnimationFrame(observe);
    });
    const startupObservation = () => admin.evaluate(() => (window as typeof window & {
      adminStartupObservation: { loadingFrames: number; brandFrames: number };
    }).adminStartupObservation);
    const openWithoutBrand = async (open: () => Promise<unknown>) => {
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      let heldChunks = 0;
      const chunks = '**/_next/static/**/*.js';
      await admin.route(chunks, async route => { heldChunks += 1; await held; await route.continue(); });
      try {
        await open();
        await expect.poll(() => heldChunks).toBeGreaterThan(0);
        const startup = admin.locator('[data-startup-screen]');
        await expect(startup).toHaveAttribute('data-startup-mode', 'admin');
        await expect(startup.locator('.startup-status')).toHaveText('로딩중...');
        await expect(startup.locator('.startup-status')).toBeVisible();
        await expect(startup.locator('.startup-brand')).toBeHidden();
        await expect(startup.locator('.startup-dots')).toBeHidden();
        await expect.poll(async () => (await startupObservation()).loadingFrames).toBeGreaterThan(0);
        expect((await startupObservation()).brandFrames, 'hydration 전 첫 HTML에도 관리자 조회에서 브랜드를 표시하지 않습니다.').toBe(0);
      } finally {
        release();
        await admin.unrouteAll({ behavior: 'wait' });
      }
    };
    await openWithoutBrand(async () => {
      await Promise.all([
        admin.waitForURL(url => url.pathname === '/', { waitUntil: 'commit' }),
        household.getByRole('button', { name: '가계부 열기', exact: true }).click({ noWaitAfter: true }),
      ]);
    });
    await expect(admin.getByText('관리자 조회 전용 ·', { exact: false })).toBeVisible();
    await expect(admin.getByRole('link', { name: '관리자 화면', exact: true })).toBeVisible();
    await expect(admin.locator('.calendar-glass')).toHaveAttribute('aria-busy', 'false');
    const homeStartup = await startupObservation();
    expect(homeStartup.brandFrames, '인증 복원·실제 원장 준비 중에도 관리자 브랜드 화면을 표시하지 않습니다.').toBe(0);
    await openWithoutBrand(() => admin.goto('/assets', { waitUntil: 'commit' }));
    await expect(admin.locator(`[data-asset-id="${created.assetId}"]`)).toContainText('25,000');
    await expect(admin.getByRole('link', { name: '관리자 화면', exact: true })).toBeVisible();
    const assetsStartup = await startupObservation();
    expect(assetsStartup.brandFrames, '조회 대상이 유지된 새 문서에서도 브랜드를 표시하지 않습니다.').toBe(0);
    await testInfo.attach('admin-startup-frames', { contentType: 'application/json',
      body: Buffer.from(JSON.stringify({ homeStartup, assetsStartup }, null, 2)) });
    await admin.goto('/assets/stats');
    await expect(admin.getByRole('button', { name: '3개월', exact: true })).toBeVisible();
    await expect(admin.getByRole('link', { name: '관리자 화면', exact: true })).toBeVisible();
    expect((await documents(request, `households/${scope.householdId}/assets`)).find(x => x.id === created.assetId)).toMatchObject({ currentBalance: 25_000, lifecycleState: 'active' });
  } finally { await context.close(); }
});

test('[ADM-003][HH-012] 실제 관리자 callable의 가구 삭제·복구와 마지막 가구원 제거·복구는 업무 데이터를 보존한다', async ({ page, request }) => {
  const scope = await createHouseholdThroughUi(page);
  const asset = await executeHouseholdCommand<{ assetId: string }>(request, { ...scope, command: 'portfolio.create-asset.v1', payload: { asset: { name: '보존할 자산', type: 'savings', owner: '가구', ownerRef: { kind: 'household' }, currentBalance: 51_000, currency: 'KRW', order: 1, isActive: true } } });
  await page.close();
  await setEmulatorAdminClaims(scope.uid);
  const admin = await signInTestAccount(request);
  const operation = async (operation: string, payload: unknown) => {
    const id = `e2e-admin-${randomUUID()}`;
    const result = await callEmulatorFunction<{ result: { kind: string; value?: unknown; error?: unknown } }>(request, 'executeAdminAccess', { contractVersion: 'admin-access.v1', requestId: id, idempotencyKey: id, operation, payload }, admin.idToken);
    expect(result.result, JSON.stringify(result.result.error)).toMatchObject({ kind: 'succeeded' });
    return result.result.value;
  };
  let household = (await documents(request, 'households')).find(x => x.id === scope.householdId)!;
  await operation('delete-household', { householdId: scope.householdId, expectedVersion: household.aggregateVersion, confirmed: true });
  household = (await documents(request, 'households')).find(x => x.id === scope.householdId)!;
  expect(household.lifecycleState).toBe('deleted');
  expect((await documents(request, `households/${scope.householdId}/assets`)).find(x => x.id === asset.assetId)?.currentBalance).toBe(51_000);
  await operation('restore-household', { householdId: scope.householdId, expectedVersion: household.aggregateVersion, reason: 'E2E 복구' });
  expect((await documents(request, 'households')).find(x => x.id === scope.householdId)?.lifecycleState).toBe('active');
  let member = (await documents(request, `households/${scope.householdId}/members`)).find(x => x.id === scope.memberId)!;
  await operation('remove-household-member', { householdId: scope.householdId, memberId: scope.memberId, expectedVersion: member.aggregateVersion, reason: 'E2E 일시 제거' });
  member = (await documents(request, `households/${scope.householdId}/members`)).find(x => x.id === scope.memberId)!;
  expect(member.lifecycleState).not.toBe('active');
  expect((await documents(request, 'households')).find(x => x.id === scope.householdId)?.lifecycleState).toBe('active');
  await expect(executeHouseholdCommand(request, { ...scope, command: 'portfolio.update-asset.v1', payload: { assetId: asset.assetId, expectedVersion: 1, changes: { currentBalance: 0 } } })).rejects.toThrow();
  await operation('restore-household-member', { householdId: scope.householdId, memberId: scope.memberId, expectedVersion: member.aggregateVersion });
  expect((await documents(request, `households/${scope.householdId}/members`)).find(x => x.id === scope.memberId)?.lifecycleState).toBe('active');
  expect((await documents(request, `households/${scope.householdId}/assets`)).find(x => x.id === asset.assetId)?.currentBalance).toBe(51_000);
});

test('[ADM-006] 실제 접속 command는 같은 문서 visitId 재전송을 중복 집계하지 않는다', async ({ page, request }) => {
  const initialVisit = page.waitForResponse(response => response.url().endsWith('/executeHouseholdCommand')
    && response.request().postDataJSON()?.data?.command === 'access.record-app-visit.v1');
  const scope = await createHouseholdThroughUi(page);
  // Closing a page does not cancel a server transaction already in flight.
  // Finish the document's own visit before measuring this separate visit ID.
  expect((await initialVisit).ok()).toBe(true);
  await page.close();
  const commandId = `app-visit-e2e-${randomUUID()}`;
  const input = { ...scope, command: 'access.record-app-visit.v1', commandId, payload: { visitId: commandId, platform: 'web' } };
  const first = await executeHouseholdCommand<{ kind: string; totalAccessCount: number }>(request, input);
  const second = await executeHouseholdCommand<{ kind: string; totalAccessCount: number }>(request, input);
  expect(first.kind).toBe('recorded');
  expect(second.kind).toBe('already-recorded');
  expect(second.totalAccessCount).toBe(first.totalAccessCount);
  const stats = await documents(request, 'operations/runtime/memberAccessStats');
  expect(stats.find(x => x.memberId === scope.memberId)?.totalAccessCount).toBe(first.totalAccessCount);
});
