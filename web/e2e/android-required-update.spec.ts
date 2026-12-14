import { devices, expect, test, type Page } from '@playwright/test';

test.use({ ...devices['Pixel 5'] });

const apk = 'https://github.com/example/household-account/releases/download/v2.1.0/household-account-v2.1.0.apk';

async function expectRequiredUpdate(page: Page, version: string, path: string) {
  await page.addInitScript(installed => {
    if (installed === '2.0.12') window.__HOUSEHOLD_NATIVE_STARTUP__ = true;
    else window.__HOUSEHOLD_STARTUP_ELAPSED_MS__ = 450;

    const operations: string[] = [];
    Object.assign(window, { updateOperations: operations });
    window.HouseholdNativeBridge = {
      onmessage: null,
      postMessage(message) {
        const { operation, requestId } = JSON.parse(message);
        operations.push(operation);
        const value = operation === 'app.get-version' ? { version: installed }
          : operation === 'startup.content-ready' ? {} : undefined;
        window.HouseholdNativeBridge?.onmessage?.({ data: JSON.stringify({
          contractVersion: 'android-bridge-response.v1', requestId,
          result: value ? { kind: 'succeeded', value } : { kind: 'rejected', error: { code: 'NOT_AVAILABLE' } },
        }) });
      },
    };
  }, version);

  // 외부 접속 없이 APK 다운로드를 시작하고, 설치 전에는 원래 화면이 유지되어야 합니다.
  await page.context().route('https://github.com/**', route => route.fulfill({
    contentType: 'application/vnd.android.package-archive',
    headers: { 'Content-Disposition': 'attachment; filename="household-account-v2.1.0.apk"' },
    body: 'fixture',
  }));
  await page.goto(path);
  const heading = page.getByRole('heading', { name: '업데이트가 필요해요', exact: true });
  await expect(heading).toBeVisible();
  await expect(page.locator('[data-startup-screen], .calendar-glass')).toHaveCount(0);
  await expect(page.getByText('현재 총자산', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '테스트 계정으로 로그인' })).toHaveCount(0);
  const operations = () => page.evaluate<string[]>(() => Reflect.get(window, 'updateOperations'));
  await expect.poll(operations).toContain('startup.content-ready');

  const link = page.getByRole('link', { name: '2.1.0 다운로드', exact: true });
  await expect(link).toHaveAttribute('href', apk);
  const [navigation, download] = await Promise.all([
    page.waitForRequest(apk), page.waitForEvent('download'), link.click(),
  ]);
  expect(download.url()).toBe(apk);
  expect(download.suggestedFilename()).toBe('household-account-v2.1.0.apk');
  expect(navigation.isNavigationRequest()).toBe(true);
  expect(navigation.frame()).toBe(page.mainFrame());
  await expect(page).toHaveURL(path);
  await expect(heading).toBeVisible();
  const calls = await operations();
  expect(calls).toContain('app.get-version');
  expect(calls.filter(op => op === 'startup.content-ready')).toHaveLength(1);
  expect(calls).not.toContain('auth.sign-in');
  expect(calls).not.toContain('session.refresh');
}

test('[AND-015][T-ANDROID-UPDATE-001] Android 2.0.12 홈은 시작 화면을 내리고 업데이트를 요구한다', async ({ page }) => {
  await expectRequiredUpdate(page, '2.0.12', '/');
});

test('[AND-015][T-ANDROID-UPDATE-001] Android 2.0.41 자산 직접 진입에도 업데이트를 요구한다', async ({ page }) => {
  await expectRequiredUpdate(page, '2.0.41', '/assets');
});
