import { expect, test } from '@playwright/test';
import { commitFixture, createHouseholdThroughUi, resetTestAccount } from './emulator';
import { iphoneSafari27, iphoneWebKit, issueShortcut, paymentCommand, submitShortcut } from './payment-helpers';

test.beforeEach(resetTestAccount);

test.describe('iPhone 구버전', () => {
  test.use({ userAgent: `${iphoneWebKit} Version/26.5 Mobile/15E148 Safari/604.1` });

  test('[IOS-013] iOS 26에서도 안내와 재발급 버튼을 표시하고 연결 확인을 제공한다', async ({ page, request }) => {
    const actor = await createHouseholdThroughUi(page);
    await issueShortcut(request, actor);
    await page.goto('/settings');
    await expect(page.getByTestId('shortcut-settings-header')).toContainText('연결 확인 대기');
    await expect(page.getByText('iOS 27 이상인지 확인해 주세요.')).toBeVisible();
    await expect(page.getByRole('button', { name: '재발급', exact: true })).toBeVisible();
    await page.locator('summary').filter({ hasText: '카드사 앱 알림 연결' }).click();
    await expect(page.getByRole('link', { name: '지출 없이 연결 확인' })).toBeVisible();
  });
});

test.describe('iPhone 홈 화면 앱', () => {
  test.use({ userAgent: `${iphoneWebKit} Mobile/15E148` });

  test('[IOS-013] 버전을 알 수 없는 홈 화면 앱에서도 연결을 진행할 수 있다', async ({ page, request }) => {
    await page.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true }));
    const actor = await createHouseholdThroughUi(page);
    await issueShortcut(request, actor);
    await page.goto('/settings');
    await page.locator('summary').filter({ hasText: '카드사 앱 알림 연결' }).click();
    await expect(page.getByRole('link', { name: '지출 없이 연결 확인' })).toBeVisible();
  });
});

test.describe('iPhone 자동 등록', () => {
  test.use({ userAgent: iphoneSafari27 });

  test('[IOS-016][IOS-017] 기존 키로 연결 안내를 열고 새 카드사 알림의 미지원 상태와 수신 시각을 확인한다', async ({ page, request }) => {
    const actor = await createHouseholdThroughUi(page);
    const credential = await issueShortcut(request, actor);
    await page.goto('/settings');
    await expect(page.getByTestId('shortcut-settings-header')).toContainText('연결 확인 대기');
    await expect(page.getByText(/설치 질문에 복사한|재발급하면 이전 키/)).toHaveCount(0);
    await expect(page.getByText('서버 전송')).toHaveCount(0);
    const guide = page.locator('summary').filter({ hasText: '카드사 앱 알림 연결' });
    const arrow = page.getByRole('img', { name: /파란 화살표 위치/ });
    const toggle = page.getByRole('img', { name: /자동화 스위치/ });
    await expect(arrow).toHaveCount(0);
    await guide.click();
    for (const illustration of [arrow, toggle]) {
      await illustration.scrollIntoViewIfNeeded();
      await expect(illustration).toBeVisible();
      await expect.poll(() => illustration.evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    }
    await expect(page.getByText(/메시지 조건에서도 자동화를 켜세요/)).toBeVisible();
    const check = page.getByRole('link', { name: '지출 없이 연결 확인' });
    await expect(check).toHaveAttribute('href', `shortcuts://run-shortcut?name=${encodeURIComponent('가계부 결제 자동등록'.normalize('NFD'))}&input=text&text=${encodeURIComponent('[가계부 연결 확인]')}`);
    const nameHelp = page.getByRole('button', { name: '단축어를 찾지 못했나요?' });
    await expect(nameHelp).toHaveAttribute('aria-expanded', 'false');
    await nameHelp.click();
    await expect(page.getByRole('link', { name: '다른 이름 형식으로 확인' })).toHaveAttribute('href',
      `shortcuts://run-shortcut?name=${encodeURIComponent('가계부 결제 자동등록')}&input=text&text=${encodeURIComponent('[가계부 연결 확인]')}`);
    await expect(page.getByRole('link', { name: 'GagegomPay로 확인' })).toHaveAttribute('href',
      `shortcuts://run-shortcut?name=GagegomPay&input=text&text=${encodeURIComponent('[가계부 연결 확인]')}`);
    await nameHelp.click();
    await expect(page.getByRole('link', { name: 'GagegomPay로 확인' })).toBeHidden();
    await expect(page.getByText('선택한 앱 알림과 ‘원’ 포함 문자(모든 발신자)')).toBeVisible();
    await expect(page.getByText('해석하지 못한 알림과 문자의 원문만')).toBeVisible();
    await expect(page.getByRole('link', { name: '새 단축어 열기' })).toHaveCount(0);
    await expect(page.getByText('iOS 27 이상인지 확인해 주세요.')).toBeVisible();
    await expect(page.getByRole('radio', { name: /단축어/ })).toHaveCount(0);
    await expect(page.getByText('직접 만들기', { exact: false })).toHaveCount(0);
    await expect(page.locator('code')).toHaveCount(0);
    await guide.click();
    await expect(toggle).toHaveCount(0);
    await expect(check).toBeHidden();

    const sample = '[카드알림]\n새카드\n새카드1234 승인 6,500원 10/12 10:22 가맹점';
    const result = await submitShortcut(request, credential.rawCredential, sample);
    expect(result).toMatchObject({ status: 422, body: { error: { code: 'UNSUPPORTED_MESSAGE' } } });
    await page.reload();
    const header = page.getByTestId('shortcut-settings-header');
    await expect(header).toContainText('마지막 수신');
    await expect(header).toContainText('제목과 본문');
    await expect(page.getByText(/알림 화면의 개인정보를 가려/)).toBeVisible();
    await expect(page.getByText('새카드1234', { exact: false })).toHaveCount(0);
  });
});

test.describe('정기 지출 터치', () => {
  test.use({ hasTouch: true });

  test('[REC-001] 자동 등록을 끄고 다시 켜도 누른 배경이 남지 않고 다른 항목은 유지된다', async ({ page, request }) => {
    const actor = await createHouseholdThroughUi(page);
    for (const plan of [
      { merchant: '통신비', amount: 69400, dayOfMonth: 11 },
      { merchant: '가족 보험료', amount: 125000, dayOfMonth: 25 },
    ]) {
      await paymentCommand(request, actor, 'recurring.create-plan.v1', { plan: { ...plan, category: 'fixed' } });
    }
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto('/settings');
    const section = page.getByRole('button', { name: /^정기 지출\s*2개$/ });
    const sectionBackground = await section.evaluate(button => getComputedStyle(button).backgroundColor);
    await section.tap();
    const toggle = page.getByRole('switch', { name: '통신비 정기 지출 자동 등록' });
    const other = page.getByRole('switch', { name: '가족 보험료 정기 지출 자동 등록' });
    await expect(toggle).toBeChecked();
    const background = await toggle.evaluate(button => getComputedStyle(button).backgroundColor);
    await toggle.tap();
    await expect(toggle).not.toBeChecked();
    await expect(page.getByText('비활성', { exact: true })).toBeVisible();
    await expect(other).toBeChecked();
    await expect(section).toHaveCSS('background-color', sectionBackground);
    await expect(toggle).toHaveCSS('background-color', background);
    await page.screenshot({ path: test.info().outputPath('recurring-off.png'), animations: 'disabled' });
    await toggle.tap();
    await expect(toggle).toBeChecked();
    await expect(page.getByText('비활성', { exact: true })).toHaveCount(0);
    await expect(toggle).toHaveCSS('background-color', background);
    await section.tap();
    await expect(toggle).toHaveCount(0);
    await expect(section).toHaveCSS('background-color', sectionBackground);
  });
});

test('[REC-001] 긴 정기 지출 목록 끝에서도 바로 입력하고 취소하면 원래 위치로 돌아간다', async ({ page, request }) => {
  const { householdId } = await createHouseholdThroughUi(page);
  await commitFixture(request, Array.from({ length: 14 }, (_, index) => ({
    path: `recurring_expenses/plan-${index}`,
    value: { householdId, merchant: `정기 구독 ${index}`, category: 'fixed', amount: 5000, dayOfMonth: index + 1 },
  })));
  await page.setViewportSize({ width: 375, height: 667 });
  await page.goto('/settings');
  await page.getByRole('button', { name: /^정기 지출\s*14개$/ }).click();
  const trigger = page.getByRole('button', { name: '새 정기 지출 추가', exact: true });
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: '새 정기 지출 추가' });
  const merchant = dialog.getByLabel('가맹점명');
  await expect(merchant).toBeFocused();
  await expect(merchant).toBeInViewport({ ratio: 1 });
  await page.setViewportSize({ width: 320, height: 380 });
  await expect(merchant).toBeInViewport({ ratio: 1 });
  await expect(dialog.getByRole('button', { name: '추가', exact: true })).toBeInViewport({ ratio: 1 });
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await merchant.fill('미저장 가맹점');
  await page.setViewportSize({ width: 375, height: 667 });
  await dialog.getByRole('button', { name: '취소' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(trigger).toBeInViewport();
  await trigger.click();
  await expect(merchant).toHaveValue('');
  await dialog.getByRole('button', { name: '닫기' }).click();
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
