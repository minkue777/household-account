import { devices, expect, test } from '@playwright/test';
import { createHouseholdThroughUi, resetTestAccount } from './emulator';
import { issueShortcut, submitShortcut } from './payment-helpers';

test.beforeEach(resetTestAccount);

test.describe('iPhone 자동 등록', () => {
  test.use({ userAgent: devices['iPhone 13'].userAgent });

  test('[IOS-016][IOS-017] 기존 키로 연결 안내를 열고 새 카드사 알림의 미지원 상태와 수신 시각을 확인한다', async ({ page, request }) => {
    const actor = await createHouseholdThroughUi(page);
    const credential = await issueShortcut(request, actor);
    await page.goto('/settings');
    await page.locator('summary').filter({ hasText: '카드사 앱 알림 연결' }).click();
    const check = page.getByRole('link', { name: '지출 없이 연결 확인' });
    await expect(check).toHaveAttribute('href', `shortcuts://run-shortcut?name=${encodeURIComponent('가계부 결제 자동등록')}&input=text&text=${encodeURIComponent('[가계부 연결 확인]')}`);
    await expect(page.getByText(/발신자 제한 없이 ‘원’ 포함/)).toBeVisible();
    await expect(page.getByRole('link', { name: '새 단축어 열기' })).toHaveCount(0);
    await page.getByRole('radio', { name: '기존 단축어' }).check();
    await expect(check).toHaveAttribute('href', /^shortcuts:\/\/run-shortcut\?/);
    expect(decodeURIComponent((await check.getAttribute('href'))!)).toContain('name=가계부 문자등록&');
    await expect(page.getByRole('link', { name: '새 단축어 열기' })).toHaveAttribute('href', 'shortcuts://create-shortcut');
    await page.locator('summary').filter({ hasText: '직접 만들기' }).click();
    await expect(page.getByRole('button', { name: '결제 필터 복사' })).toBeVisible();
    await expect(page.locator('code')).toHaveCount(0);

    const sample = '[카드알림]\n새카드\n새카드1234 승인 6,500원 10/12 10:22 가맹점';
    const result = await submitShortcut(request, credential.rawCredential, sample);
    expect(result).toMatchObject({ status: 422, body: { error: { code: 'UNSUPPORTED_MESSAGE' } } });
    await page.reload();
    const header = page.getByTestId('shortcut-settings-header');
    await expect(header).toContainText('마지막 수신');
    await expect(header).toContainText('제목과 본문');
    await expect(page.getByText(/개인정보를 가린 알림 화면/)).toBeVisible();
    await expect(page.getByText('새카드1234', { exact: false })).toHaveCount(0);
  });
});

test('설정의 네 섹션은 다른 화면에서 돌아오면 접히고 저장한 테마는 유지된다', async ({ page }, testInfo) => {
  if (testInfo.project.name === 'ios-webkit') {
    await page.addInitScript(() => Object.defineProperty(navigator, 'standalone', { get: () => true }));
  }
  await createHouseholdThroughUi(page);
  await page.evaluate(() => localStorage.setItem('app-theme', 'warm'));
  await page.locator('a[href="/settings"]').click();
  await expect(page.getByRole('heading', { name: '설정', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: '홈으로 돌아가기' })).toHaveAttribute('href', '/');
  const labels = ['카드 등록', '카테고리', '가맹점 규칙', '정기 지출'];
  const headings = () => labels.map(label => page.getByRole('button', { name: new RegExp(`^${label}`) }).and(page.locator('[aria-expanded]')));
  const openAll = async () => {
    for (const heading of headings()) {
      await expect(heading).toHaveAttribute('aria-expanded', 'false');
      await heading.click();
      await expect(heading).toHaveAttribute('aria-expanded', 'true');
    }
  };
  const expectClosed = async () => {
    for (const heading of headings()) await expect(heading).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByRole('button', { name: /^선셋 웜/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^테마/ })).toHaveCount(0);
  };
  await openAll();
  await page.locator('header a[href="/"]').click();
  await page.locator('a[href="/settings"]').click();
  await expectClosed();

  await openAll();
  await page.goto('/');
  await page.goBack();
  await expectClosed();
  expect(await page.evaluate(() => localStorage.getItem('app-theme'))).toBe('warm');
});
