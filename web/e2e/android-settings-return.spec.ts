import { devices, expect, test } from '@playwright/test';
import { createHouseholdThroughUi, issueEmulatorWebViewSession, resetTestAccount } from './emulator';

test.use({ ...devices['Pixel 5'] });
test.beforeEach(resetTestAccount);

test('[LED-001] Android 설정에서 문서를 다시 여는 뒤로가기도 시작 그림 없이 홈으로 복귀한다', async ({ page }) => {
  // 홈이 미리 받아 두는 설정 요청부터 실패시키되 실제 HTML 요청은 그대로 통과시킵니다.
  let interrupted = false;
  await page.route(url => url.pathname === '/settings' && url.searchParams.has('_rsc'), route => {
    interrupted = true;
    return route.abort();
  });
  const { idToken, householdId, memberId } = await createHouseholdThroughUi(page);
  await page.exposeFunction('issueWebViewSession', async () => {
    const { customToken, principalUid, signedInUserResolution } = await issueEmulatorWebViewSession(page.request, idToken);
    return { customToken, principalUid, signedInUserResolution };
  });

  // WebView에서 새로 열린 문서에는 브리지만 남고 첫 실행 시각은 주입되지 않습니다.
  await page.addInitScript(scope => {
    window.HouseholdNativeBridge = {
      onmessage: null,
      async postMessage(message) {
        const { requestId, operation } = JSON.parse(message);
        const value = operation === 'app.get-version' ? { version: '2.1.0' }
          : operation === 'auth.sign-in' ? await Reflect.get(window, 'issueWebViewSession')()
          : operation === 'session.refresh' ? scope : undefined;
        window.HouseholdNativeBridge?.onmessage?.({ data: JSON.stringify({
          contractVersion: 'android-bridge-response.v1', requestId,
          result: value ? { kind: 'succeeded', value } : { kind: 'rejected', error: { code: 'NOT_AVAILABLE' } },
        }) });
      },
    };
    const observed = { continuation: false, visible: false };
    Object.assign(window, { returnStartup: observed });
    const observe = () => {
      observed.continuation ||= !!document.querySelector('[data-startup-mode="continuation"]');
      observed.visible ||= Array.from(document.querySelectorAll('.startup-brand, .startup-dots'))
        .some(element => element.getClientRects().length > 0 && getComputedStyle(element).visibility === 'visible');
      if (!document.querySelector('header h1')) requestAnimationFrame(observe);
    };
    requestAnimationFrame(observe);
  }, { householdId, memberId, sessionGeneration: 1 });

  await Promise.all([
    page.waitForRequest(request => request.isNavigationRequest() && new URL(request.url()).pathname === '/settings'),
    page.getByRole('link', { name: '설정', exact: true }).click(),
  ]);
  await expect(page.getByRole('heading', { name: '설정', exact: true })).toBeVisible();
  expect(interrupted).toBe(true);
  const readStartup = () => page.evaluate(() => Reflect.get(window, 'returnStartup'));
  expect(await readStartup()).toEqual({ continuation: true, visible: false });

  await page.goBack();
  await expect(page).toHaveURL('/');
  await expect(page.locator('.calendar-glass')).toHaveAttribute('aria-busy', 'false');
  await expect(page.locator('[data-startup-screen]')).toHaveCount(0);
  expect(await page.evaluate(() =>
    (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming).type
  )).toBe('back_forward');
  expect(await readStartup()).toEqual({ continuation: true, visible: false });
});
