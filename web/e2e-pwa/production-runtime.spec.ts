import { devices, expect, test, type Page } from '@playwright/test';
import { observeWorkerActivation } from './worker-activation-observer';
import { createServer, request as httpRequest, type ServerResponse } from 'node:http';

// Windows GPU에서 같은 장면의 색상 채널이 1~2단계씩 달라져 픽셀 비교만 소프트웨어로 그립니다.
const pixelTest = process.platform === 'win32'
  ? test.extend({ launchOptions: { args: ['--disable-gpu-rasterization'] } })
  : test;

test('[T-PWA-INSTALL-001][T-WEBVIEW-004] CSS·원본 그림·앱 JS보다 곰과 저장된 이름을 먼저 표시하고 관리자 조회에는 숨긴다', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let releaseStyles!: () => void;
  const styles = new Promise<void>(resolve => { releaseStyles = resolve; });
  const held: string[] = [];
  await page.route(/\/_next\/static\/.*\.(js|webp)(\?|$)/, async route => {
    held.push(route.request().url());
    await pending;
    await route.continue();
  });
  try {
    await page.goto('/', { waitUntil: 'commit' });
    const startup = page.locator('[data-startup-screen]');
    await expect(startup.getByRole('heading', { name: '모두의 가계부' })).toBeVisible();
    await expect(page.locator('meta[name="theme-color"][media^="not all"]')).toHaveAttribute('content', '#ffffff');
    await expect(page.locator('html')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(page.locator('body')).toHaveCSS('background-image', /gradient/);
    await expect(startup).toHaveCSS('background-color', 'rgb(6, 25, 68)');
    for (const asset of ['startup-night.', 'startup-illustration.', '.js']) {
      await expect.poll(() => held.some(url => url.includes(asset))).toBe(true);
    }

    await page.evaluate(() => localStorage.setItem('household-account.signed-in-membership.v1', JSON.stringify({
      version: 5, principalUid: 'test-user',
      resolution: {
        kind: 'membership-found', membership: { householdId: 'test-home', status: 'active' },
        household: { id: 'test-home', name: '아침햇살네' },
      },
    })));
    await page.route(/\/_next\/static\/css\/.*\.css(\?|$)/, async route => {
      held.push(route.request().url());
      await styles;
      await route.continue();
    });
    await page.reload({ waitUntil: 'commit' });
    await expect.poll(() => held.some(url => url.includes('.css'))).toBe(true);
    await expect(startup.getByText('로딩중...', { exact: true })).toHaveCSS('clip', 'rect(0px, 0px, 0px, 0px)');
    await expect(startup.getByRole('heading', { name: '아침햇살네' })).toBeVisible();
    await expect(startup.getByText('가계부 · 자산관리')).toBeVisible();
    await expect(startup.locator('.startup-subtitle')).toHaveCSS('font-family', /Pretendard Variable/);
    await expect(startup.locator('img')).toHaveJSProperty('naturalWidth', 0);

    const geometry = () => startup.locator('.startup-illustration-frame, .startup-title, .startup-subtitle')
      .evaluateAll(items => items.map(item => {
        const { x, y, width, height } = item.getBoundingClientRect();
        return [x + width / 2, y, height];
      }));
    const first = await geometry();
    // CSS 선언만 확인하면 아직 다운로드되지 않은 원본 URL도 정상으로 보입니다.
    const frame = await page.screenshot();
    const colors = await page.evaluate(async png => {
      const image = new Image();
      image.src = 'data:image/png;base64,' + png;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(image, 0, 0);
      const pixel = (x: number, y: number) => ctx.getImageData(x, y, 1, 1).data;
      const village = ctx.getImageData(0, 615, image.width, 110).data;
      let lights = 0;
      for (let i = 0; i < village.length; i += 4) {
        if (village[i] > 190 && village[i] - village[i + 2] > 65) lights++;
      }
      const center = ctx.getImageData(60, 175, 270, 230).data;
      let santaRed = 0;
      for (let i = 0; i < center.length; i += 4) {
        if (center[i] > 150 && center[i] - center[i + 1] > 70) santaRed++;
      }
      // DOM의 문자만 있고 화면에는 곰만 보이는 경우도 검출합니다.
      const palePixels = (top: number, height: number) => {
        const pixels = ctx.getImageData(60, top, 270, height).data;
        let count = 0;
        for (let i = 0; i < pixels.length; i += 4) {
          if (pixels[i] > 190 && pixels[i + 1] > 205 && pixels[i + 2] > 220) count++;
        }
        return count;
      };
      return { sky: pixel(20, 40)[2], horizon: pixel(20, 630)[2], moon: pixel(281, 136)[0], lights, santaRed,
        title: palePixels(450, 60), subtitle: palePixels(515, 30) };
    }, frame.toString('base64'));
    expect(colors.horizon - colors.sky).toBeGreaterThan(80);
    expect(colors.moon).toBeGreaterThan(220);
    expect(colors.lights).toBeGreaterThan(100);
    expect(colors.santaRed).toBeGreaterThan(200);
    expect(colors.title).toBeGreaterThan(250);
    expect(colors.subtitle).toBeGreaterThan(40);

    releaseStyles();
    await expect(page.locator('body')).toHaveCSS('background-image', /gradient/);
    expect(await geometry()).toEqual(first);

    await page.evaluate(() => sessionStorage.setItem('household-account.admin-household-view.v1',
      JSON.stringify({ householdId: 'admin-preview', householdName: '관리자 조회' })));
    await page.reload({ waitUntil: 'commit' });
    await expect(startup).toHaveAttribute('data-startup-mode', 'admin');
    await expect(startup).toHaveCSS('background-image', 'none');
    await expect(startup).toHaveCSS('background-color', 'rgb(255, 255, 255)');
    await expect(startup.locator('.startup-brand')).toBeHidden();
    await page.goto('/admin', { waitUntil: 'commit' });
    await expect(page.getByText('로그인 상태를 확인하는 중입니다.')).toBeVisible();
    await expect(startup).toHaveCount(0);
  } finally {
    releaseStyles();
    release();
  }
});

test('[T-PWA-INSTALL-001] 홈 HTML의 첫 리소스 링크 전부터 설치 앱에 밤하늘 배경색을 적용한다', async ({ page, request }) => {
  const html = await (await request.get('/')).text();
  expect(html).not.toContain('apple-touch-startup-image');
  expect(html).not.toContain('/launch/');
  const firstLink = html.indexOf('<link ');
  expect(firstLink).toBeGreaterThan(0);
  const prefix = html.slice(0, firstLink);
  // 데스크톱 브라우저에서 홈 화면 실행 조건만 바꾸고 실제 빌드의 첫 부분을 그대로 읽습니다.
  await page.setContent(prefix.replaceAll('display-mode: standalone', 'display-mode: browser'));
  await expect(page.locator('html')).toHaveCSS('background-color', 'rgb(6, 25, 68)');
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark');
  await page.setContent(prefix);
  await expect(page.locator('style[data-startup-base]')).toHaveAttribute('media', '(display-mode: standalone)');
  await expect(page.locator('html')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
});

pixelTest('[T-PWA-INSTALL-001] iPhone 홈 화면 앱과 일반 탭은 같은 시작 효과를 재생하고 동작 줄이기 설정을 따른다', async ({ browser, baseURL }) => {
  const frames: Buffer[] = [];
  for (const standalone of [true, false]) {
    const page = await browser.newPage({
      ...devices['iPhone 13'], baseURL, serviceWorkers: 'block', reducedMotion: 'no-preference',
    });
    try {
      await page.addInitScript(value => {
        Object.defineProperty(navigator, 'standalone', { value });
      }, standalone);
      await page.route('**/*.js*', route => route.abort());
      await page.goto('/');
      const startup = page.locator('[data-startup-mode="brand"]');
      await expect(startup.locator('.startup-dots')).toHaveCount(0);
      const animations = () => startup.evaluate(root =>
        root.getAnimations({ subtree: true }).map(item => (item as CSSAnimation).animationName).sort());
      expect(await animations()).toEqual([
        'startup-comet', 'startup-snow', 'village-glints', 'village-lights',
      ]);
      // 두 페이지의 다운로드 시간과 무관하게 효과를 같은 시점에서 비교합니다.
      const comet = await startup.evaluate(async root => {
        const effects = root.getAnimations({ subtree: true });
        for (const effect of effects) effect.pause();
        await Promise.all(effects.map(effect => effect.ready));
        const sample = (ms: number) => {
          for (const effect of effects) effect.currentTime = ms;
          const style = getComputedStyle(root, '::after');
          const { e: x, f: y } = new DOMMatrix(style.transform);
          return { x, y, opacity: Number(style.opacity) };
        };
        return { start: sample(800), end: sample(1800), middle: sample(1300) };
      });
      expect(comet.start).toEqual({ x: 0, y: 0, opacity: 0 });
      expect(comet.end).toEqual({ x: -115, y: 61, opacity: 0 });
      expect(comet.middle.opacity).toBeCloseTo(1);
      expect(comet.middle.x).toBeCloseTo(-57.5);
      expect(comet.middle.y).toBeCloseTo(30.5);
      frames.push(await stableStartupFrame(page));
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await expect.poll(animations).toEqual([]);
    } finally {
      await page.close();
    }
  }
  expect(frames[0].equals(frames[1]), '시작 후 1.3초에 별똥별이 가장 밝을 때의 화면').toBe(true);
});

async function stableStartupFrame(page: Page, capture = () => page.screenshot({ scale: 'device' })) {
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  // 글꼴 준비와 실제 화면 합성이 끝나는 시점이 달라 두 프레임이 같아진 뒤 비교합니다.
  let frame = await capture();
  await expect.poll(async () => {
    const previous = frame;
    frame = await capture();
    return frame.equals(previous);
  }).toBe(true);
  return frame;
}

async function captureIphoneStartup(page: Page) {
  const frame = await stableStartupFrame(page);
  // 빈 화면끼리도 동일하게 찍힐 수 있습니다. 실제 그림과 두 문구를 각 요소의 화면 영역에서 확인합니다.
  const scene = await page.evaluate(async png => {
    const image = new Image();
    image.src = 'data:image/png;base64,' + png;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(image, 0, 0);
    const fraction = (selector: string, red = false) => {
      const rect = document.querySelector(selector)!.getBoundingClientRect();
      const scale = window.devicePixelRatio;
      const pixels = ctx.getImageData(rect.x * scale, rect.y * scale, rect.width * scale, rect.height * scale).data;
      let count = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        if (red ? pixels[i] > 150 && pixels[i] - pixels[i + 1] > 70
          : pixels[i] > 190 && pixels[i + 1] > 205 && pixels[i + 2] > 185) count++;
      }
      return count / (pixels.length / 4);
    };
    const titleStyle = getComputedStyle(document.querySelector('.startup-title')!);
    const titleFont = titleStyle.getPropertyValue('--font-startup-title').split(',')[0].replace(/["']/g, '').trim();
    return {
      titleFont,
      titleFamily: titleStyle.fontFamily,
      moon: ctx.getImageData(.72 * image.width, .16 * image.height, 1, 1).data[0],
      hat: fraction('.startup-illustration', true),
      title: fraction('.startup-title'),
      subtitle: fraction('.startup-subtitle'),
    };
  }, frame.toString('base64'));
  expect(scene.titleFont).not.toBe('');
  expect(scene.titleFamily).toContain(scene.titleFont);
  expect(scene.moon).toBeGreaterThan(210);
  expect(scene.hat).toBeGreaterThan(.05);
  expect(scene.title).toBeGreaterThan(.05);
  expect(scene.subtitle).toBeGreaterThan(.015);
  return frame;
}

for (const { width, height, scale, name } of [
  { width: 390, height: 844, scale: 3, name: '' },
  { width: 393, height: 852, scale: 3, name: '아침햇살네' },
  { width: 320, height: 568, scale: 2, name: '작은 화면에서 줄이 바뀌는 긴 가구 이름' },
]) {
  pixelTest(`[T-PWA-INSTALL-001] iPhone ${width}×${height}에서 홈 화면 앱과 일반 탭의 미리보기와 원본 화면이 각각 일치한다`, async ({ browser, baseURL }) => {
    const capture = async (standalone: boolean) => {
      const page = await browser.newPage({
        ...devices['iPhone 13'], baseURL, screen: { width, height }, viewport: { width, height },
        deviceScaleFactor: scale, serviceWorkers: 'block', reducedMotion: 'reduce',
      });
      let release!: () => void;
      const artwork = new Promise<void>(resolve => { release = resolve; });
      try {
        await page.addInitScript(({ standalone, name }) => {
          Object.defineProperty(navigator, 'standalone', { value: standalone });
          if (name) localStorage.setItem('household-account.signed-in-membership.v1', JSON.stringify({
            version: 5, principalUid: 'test', resolution: {
              kind: 'membership-found', membership: { householdId: 'test', status: 'active' },
              household: { id: 'test', name },
            },
          }));
        }, { standalone, name });
        const requests: string[] = [];
        page.on('request', request => requests.push(new URL(request.url()).pathname));
        await page.route('**/*.js*', route => route.abort());
        await page.route(/\.webp(\?|$)/, async route => {
          await artwork;
          await route.continue();
        });
        await page.goto('/', { waitUntil: 'domcontentloaded' });
        const startup = page.locator('[data-startup-mode="brand"]');
        await expect(page.locator('meta[name="theme-color"][media="(display-mode: standalone)"]')).toHaveAttribute('content', '#061944');
        await expect(page.locator('[data-startup-ios], [data-startup-name], .startup-iphone-poster, .startup-sky-edge')).toHaveCount(0);
        await expect(page.locator('link[rel~="apple-touch-startup-image"], link[href*="/launch/"], link[href*=".jpg" i], link[href*=".jpeg" i]')).toHaveCount(0);
        await expect(startup).toHaveCSS('background-image', /startup-night/);
        expect(await startup.boundingBox()).toEqual({ x: 0, y: 0, width, height });
        const title = startup.getByRole('heading', { name: name || '모두의 가계부', exact: true });
        const subtitle = startup.getByText('가계부 · 자산관리', { exact: true });
        await expect(title).toHaveCSS('font-weight', '400');
        await expect(subtitle).toHaveCSS('font-family', /Pretendard Variable/);
        await expect(subtitle).toHaveCSS('font-weight', '580');
        if (width === 320) {
          expect(await title.evaluate(node => node.scrollWidth <= node.clientWidth &&
            node.clientHeight > parseFloat(getComputedStyle(node).lineHeight) * 1.5)).toBe(true);
        }
        for (const part of [startup.locator('img'), title, subtitle]) {
          await expect(part).toBeVisible();
          // 교차 면적 비율은 소수점 좌표에서 반올림되므로 실제 네 모서리를 검사합니다.
          expect(await part.evaluate(el => {
            const rect = el.getBoundingClientRect();
            return rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight;
          })).toBe(true);
        }
        await expect(startup.locator('img')).toHaveJSProperty('naturalWidth', 0);
        const preview = await captureIphoneStartup(page);
        release();
        await page.waitForLoadState('load');
        await expect(startup.locator('img')).toHaveJSProperty('naturalWidth', 1345);
        const original = await captureIphoneStartup(page);
        expect(requests.filter(path => /\/launch\/|\.jpe?g$/i.test(path))).toEqual([]);
        expect(requests.some(path => path.includes('startup-night.'))).toBe(true);
        expect(requests.some(path => path.includes('startup-illustration.'))).toBe(true);
        return { preview, original };
      } finally {
        release();
        await page.close();
      }
    };
    const tab = await capture(false);
    const app = await capture(true);
    expect(app.preview.equals(tab.preview), 'WebP가 도착하기 전의 화면').toBe(true);
    expect(app.original.equals(tab.original), 'WebP가 도착한 뒤의 화면').toBe(true);
  });
}

pixelTest('[T-PWA-INSTALL-001] iPhone 상하단 여백이 달라져도 설치 앱과 일반 탭에서 그림과 문구의 위치가 고정된다', async ({ browser, baseURL }, testInfo) => {
  const screen = { width: 393, height: 852 };
  const frames = new Map<number, Buffer>();
  let initialScene: unknown;
  for (const standalone of [false, true]) {
    const page = await browser.newPage({
      ...devices['iPhone 13'], baseURL, screen, viewport: screen, serviceWorkers: 'block', reducedMotion: 'reduce',
    });
    try {
      await page.addInitScript(value => {
        Object.defineProperty(navigator, 'standalone', { value });
        // 이전 설치본이 남긴 상태 표시줄 높이도 현재 창에 영향을 주지 않습니다.
        localStorage.setItem('household.pwa.startup-inset.v1', JSON.stringify({ width: 393, height: 852, inset: 59 }));
      }, standalone);
      await page.route('**/*.js*', route => route.abort());
      await page.goto('/');
      const session = await page.context().newCDPSession(page);
      const startup = page.locator('[data-startup-mode="brand"]');
      const capture = async () => {
        const { data } = await session.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
        return Buffer.from(data, 'base64');
      };
      for (const height of [852, 793, 747, 793, 852]) {
        await session.send('Emulation.setDeviceMetricsOverride', {
          width: screen.width, height, screenWidth: screen.width, screenHeight: screen.height,
          deviceScaleFactor: 3, mobile: true,
        });
        await expect.poll(() => startup.boundingBox()).toEqual({ x: 0, y: 0, width: screen.width, height });
        const scene = await startup.evaluate(root => {
          const parts = ['.startup-illustration-frame', '.startup-title', '.startup-subtitle'];
          return {
            sky: getComputedStyle(root).backgroundSize,
            village: getComputedStyle(root.querySelector('.startup-village')!, '::before').top,
            boxes: parts.map(selector => root.querySelector(selector)!.getBoundingClientRect().toJSON()),
          };
        });
        expect(scene.sky).toContain('786px');
        expect(scene.boxes.at(-1)!.bottom).toBeLessThanOrEqual(height - 12);
        initialScene ??= scene;
        expect(scene, height + 'px에서 그림이나 문구가 움직였습니다.').toEqual(initialScene);
        const data = await stableStartupFrame(page, capture);
        const expected = frames.get(height);
        if (!expected) frames.set(height, data);
        else if (!data.equals(expected)) {
          await testInfo.attach('before-resize', { body: expected, contentType: 'image/png' });
          await testInfo.attach('after-resize', { body: data, contentType: 'image/png' });
          throw new Error('창 높이 ' + height + 'px에서 시작 그림이 달라졌습니다.');
        }
      }
    } finally {
      await page.close();
    }
  }
});

test('[T-PWA-005][PWA-006][PWA-007] 알림 주소는 HTTP redirect로 편집 대상을 보존하고 CSP 차단 없이 화면을 연다', async ({ page, request }) => {
  const blockedScripts: string[] = [];
  const browserErrors: string[] = [];
  page.on('console', message => {
    if (/Refused to execute inline script|violates.*script-src|Executing inline script violates/i.test(message.text())) blockedScripts.push(message.text());
  });
  page.on('pageerror', error => browserErrors.push(error.message));

  for (const id of ['notification-route-probe', '한글/거래?수정#1&edit=other']) {
    const route = `/expenses/${encodeURIComponent(id)}/edit`;
    const redirect = await request.get(route, { maxRedirects: 0 });
    expect(redirect.status()).toBe(307);
    expect(redirect.headers()['cache-control']).toContain('no-store');
    const destination = new URL(redirect.headers().location, redirect.url());
    expect(destination.origin).toBe(new URL(redirect.url()).origin);
    expect(destination.pathname).toBe('/');
    expect(Array.from(destination.searchParams)).toEqual([['edit', id]]);
    expect(destination.hash).toBe('');
    expect(await redirect.text()).not.toContain('<script');

    // 로그인 복원 전에도 대상 ID를 잃거나 빈 화면에 멈추지 않아야 합니다.
    await page.goto(route);
    await expect(page.getByRole('button', { name: /\uB85C\uADF8\uC778/ }).first()).toBeVisible();
    expect(new URL(page.url()).searchParams.get('edit')).toBe(id);
  }
  expect(blockedScripts).toEqual([]);
  expect(browserErrors).toEqual([]);
});

test('[T-PWA-006][T-PWA-002][PWA-004][PWA-008] 온라인 조회의 HTTP 응답을 기다리는 동안에도 새 worker로 갱신한다', async ({ page, baseURL }) => {
  // Serve the actual production build through a local proxy. Only this explicit
  // read is held by a real HTTP server; worker code/messages/clocks are unchanged.
  let heldResponse: ServerResponse | undefined;
  let received!: () => void;
  const requestReceived = new Promise<void>(resolve => { received = resolve; });
  const upstream = new URL(baseURL!);
  const server = createServer((request, response) => {
    if (request.url === '/__pwa_pending_read') {
      heldResponse = response;
      received();
      return;
    }
    const outgoing = httpRequest({ hostname: upstream.hostname, port: upstream.port,
      path: request.url, method: request.method, headers: request.headers }, incoming => {
      response.writeHead(incoming.statusCode!, incoming.headers);
      incoming.pipe(response);
    });
    outgoing.on('error', () => { response.writeHead(502); response.end(); });
    request.pipe(outgoing);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('PWA proxy did not bind a port');
  const origin = `http://127.0.0.1:${address.port}`;
  try {
    await page.goto(origin);
    await expect(page.getByRole('button', { name: /\uB85C\uADF8\uC778/ }).first()).toBeVisible();
    await page.evaluate(async () => {
      await navigator.serviceWorker.register('/sw.js', { scope: '/' });
      await navigator.serviceWorker.ready;
    });
    await page.reload();
    await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller?.scriptURL)).toBe(`${origin}/sw.js`);
    await expect(page.getByRole('button', { name: /로그인/ }).first()).toBeVisible();
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const pendingRead = await page.evaluateHandle(() => {
      const result = { settled: false, body: '' };
      void fetch('/__pwa_pending_read').then(response => response.text()).then(body => {
        result.body = body;
        result.settled = true;
      });
      return result;
    });
    await requestReceived;
    await page.evaluate(async () => { await navigator.serviceWorker.register('/sw.js?pending-read-update=1', { scope: '/' }); });
    await expect.poll(() => page.evaluate(async () => (await navigator.serviceWorker.getRegistration('/'))?.waiting?.state)).toBe('installed');
    await page.evaluate(async () => {
      const waiting = (await navigator.serviceWorker.getRegistration('/'))!.waiting!;
      const channel = new MessageChannel();
      const version = await new Promise<string>(resolve => {
        channel.port1.onmessage = event => { channel.port1.close(); resolve(event.data.workerVersion); };
        waiting.postMessage({ type: 'GET_WORKER_VERSION' }, [channel.port2]);
      });
      waiting.postMessage({ type: 'ACTIVATE_WAITING_WORKER', workerVersion: version });
    });
    await expect.poll(() => page.evaluate(async () => {
      const registration = (await navigator.serviceWorker.getRegistration('/'))!;
      return { controller: navigator.serviceWorker.controller?.scriptURL,
        active: registration.active?.scriptURL, state: registration.active?.state };
    })).toEqual({ controller: `${origin}/sw.js?pending-read-update=1`,
      active: `${origin}/sw.js?pending-read-update=1`, state: 'activated' });
    expect(heldResponse?.writableEnded).toBe(false);
    expect(await pendingRead.evaluate(result => result.settled)).toBe(false);
    heldResponse!.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
    heldResponse!.end('online response after worker update');
    await expect.poll(() => pendingRead.evaluate(result => result.body)).toBe('online response after worker update');
    const cachedPaths = await page.evaluate(async () => (await Promise.all((await caches.keys()).map(async name =>
      (await (await caches.open(name)).keys()).map(request => new URL(request.url).pathname)))).flat());
    expect(cachedPaths).not.toContain('/__pwa_pending_read');
    await pendingRead.dispose();
  } finally {
    heldResponse?.end();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test('[T-PWA-INSTALL-001][T-PWA-001][T-PWA-003][PWA-001][PWA-002][PWA-003][PWA-004][PWA-005][PWA-007][PWA-008] 빌드된 HTML의 CSP가 hydration을 허용하고 실제 root worker가 static만 cache한다', async ({ page, context, request }, testInfo) => {
  const workerObservation = observeWorkerActivation(context);
  // Handles in the old worker are destroyed during replacement. Keep native
  // running/status transitions outside that worker so failure evidence survives.
  const browserSession = await context.newCDPSession(page);
  const browserWorkerEvents: Array<Record<string, unknown>> = [];
  browserSession.on('ServiceWorker.workerVersionUpdated', event => {
    browserWorkerEvents.push({ type: 'versions', atMs: performance.now(), versions: event.versions });
  });
  browserSession.on('ServiceWorker.workerErrorReported', event => {
    browserWorkerEvents.push({ type: 'error', atMs: performance.now(), error: event.errorMessage });
  });
  await browserSession.send('ServiceWorker.enable');
  const blockedScripts: string[] = [];
  page.on('console', message => { if (/Refused to execute inline script|violates.*script-src/i.test(message.text())) blockedScripts.push(message.text()); });
  const response = await page.goto('/');
  expect(response?.headers()['content-security-policy']).toContain("frame-ancestors 'none'");
  expect(response?.headers()['content-security-policy']).not.toContain("script-src 'unsafe-inline'");
  expect(response?.headers()['strict-transport-security']).toContain('max-age=31536000');
  expect(response?.headers()['x-content-type-options']).toBe('nosniff');
  expect(response?.headers()['referrer-policy']).not.toBe('unsafe-url');
  expect(response?.headers()['permissions-policy']).toContain('camera=()');
  const manifest = await (await request.get('/manifest.json')).json();
  expect(manifest).toMatchObject({ start_url: '/', display: 'standalone', orientation: 'portrait' });
  expect(manifest.icons.map((icon: { sizes: string }) => icon.sizes)).toEqual(expect.arrayContaining(['192x192', '512x512']));
  expect(manifest.background_color).toBe('#061944');
  expect(manifest.theme_color).toBe(manifest.background_color);
  const appleIcon = page.locator('link[rel="apple-touch-icon"]');
  await expect(appleIcon).toHaveAttribute('sizes', '180x180');
  const iconUrl = await appleIcon.getAttribute('href');
  expect(iconUrl).toBe('/icons/household-pajamas-apple-touch.png');
  const apple = await request.get(iconUrl!);
  expect(apple.headers()['content-type']).toContain('image/png');
  const icon = await apple.body();
  expect([icon.readUInt32BE(16), icon.readUInt32BE(20)]).toEqual([180, 180]);
  await expect(page.locator('link[rel~="apple-touch-startup-image"], link[href*="/launch/"]')).toHaveCount(0);
  expect((await request.get('/firebase-messaging-sw.js')).status()).toBe(404);
  await expect(page.getByRole('button', { name: /\uB85C\uADF8\uC778/ }).first()).toBeVisible();
  const fonts = await page.evaluate(async () => {
    await document.fonts.ready;
    return {
      family: getComputedStyle(document.body).fontFamily,
      loaded: Array.from(document.fonts).filter(face => face.status === 'loaded').map(face => face.family),
      urls: performance.getEntriesByType('resource').map(entry => entry.name).filter(url => /\.(?:woff2?|ttf|otf)(?:\?|$)/i.test(url)),
    };
  });
  expect(fonts.family).toContain('Pretendard');
  expect(fonts.loaded).toContain('Pretendard Variable');
  expect(fonts.urls.length).toBeGreaterThan(0);
  expect(fonts.urls.every(url => new URL(url).origin === new URL(page.url()).origin)).toBe(true);
  const subset = fonts.urls.find(url => url.includes('/PretendardVariable.subset.'));
  expect(subset).toBeDefined();
  await page.evaluate(async () => {
    await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    await navigator.serviceWorker.ready;
  });
  await workerObservation.ready();
  const precachedPaths = await page.evaluate(async () => {
    const name = (await caches.keys()).find(key => key.startsWith('household-static-v1-'));
    if (!name) return [];
    return (await (await caches.open(name)).keys()).map(request => new URL(request.url).pathname);
  });
  expect(precachedPaths.some(path => path.endsWith('.woff2'))).toBe(true);
  expect(precachedPaths.filter(path => path.includes('/PretendardVariable.subset.'))).toEqual([]);
  await page.reload();
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller?.scriptURL)).toContain('/sw.js');
  // A controller alone does not mean the reloaded login UI and its fonts are ready.
  // Late static requests during worker shutdown are covered separately by the race test.
  await expect(page.getByRole('button', { name: /로그인/ }).first()).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.evaluate(async () => {
    await fetch('/icons/icon-192x192.png');
    await fetch('/?householdId=must-not-cache');
  });
  const readCachedUrls = () => page.evaluate(async () =>
    (await Promise.all((await caches.keys()).map(async name => (await (await caches.open(name)).keys()).map(request => request.url)))).flat()
  );
  await expect.poll(readCachedUrls).not.toEqual([]);
  await expect.poll(readCachedUrls).toContain(subset);
  const cachedUrls = await readCachedUrls();
  expect(cachedUrls.length).toBeGreaterThan(0);
  for (const value of cachedUrls) {
    const url = new URL(value);
    expect(url.pathname.startsWith('/_next/static/') || /^\/icons\/icon-\d+x\d+\.png$/.test(url.pathname)).toBe(true);
    expect(url.search).not.toContain('householdId');
  }
  expect(blockedScripts).toEqual([]);
  // 헤더 문자열 존재뿐 아니라 실제 브라우저가 임의 inline script 실행을 막는지 확인합니다.
  await page.evaluate(() => {
    const script = document.createElement('script');
    script.textContent = 'window.__e2eUntrustedInlineExecuted = true;';
    document.head.appendChild(script);
  });
  await expect.poll(() => blockedScripts.length).toBeGreaterThan(0);
  expect(await page.evaluate(() => (window as typeof window & { __e2eUntrustedInlineExecuted?: boolean }).__e2eUntrustedInlineExecuted)).toBeUndefined();
  expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).map(registration => new URL(registration.scope).pathname))).toEqual(['/']);

  // Observe the real registration lifecycle without replacing workers, messages or clocks.
  const lifecycle = await page.evaluateHandle(async () => {
    const registration = (await navigator.serviceWorker.getRegistration('/'))!;
    const describe = (worker: ServiceWorker | null) => worker
      ? { scriptURL: worker.scriptURL, state: worker.state } : null;
    const current = () => ({ controller: describe(navigator.serviceWorker.controller),
      active: describe(registration.active), waiting: describe(registration.waiting), installing: describe(registration.installing) });
    const events: Array<{ reason: string; atMs: number; state: ReturnType<typeof current> }> = [];
    const record = (reason: string) => {
      events.push({ reason, atMs: performance.now(), state: current() });
      if (events.length > 30) events.shift();
    };
    const watched = new Map<ServiceWorker, () => void>();
    const discover = () => {
      for (const worker of [registration.active, registration.waiting, registration.installing]) {
        if (!worker || watched.has(worker)) continue;
        const changed = () => record(worker.scriptURL + ':' + worker.state);
        watched.set(worker, changed); worker.addEventListener('statechange', changed);
      }
      record('registration');
    };
    const controllerChanged = () => record('controllerchange');
    registration.addEventListener('updatefound', discover);
    navigator.serviceWorker.addEventListener('controllerchange', controllerChanged);
    discover();
    return { read: () => ({ current: current(), events }), dispose: () => {
      registration.removeEventListener('updatefound', discover);
      navigator.serviceWorker.removeEventListener('controllerchange', controllerChanged);
      watched.forEach((listener, worker) => worker.removeEventListener('statechange', listener));
    } };
  });
  try {
    // A second worker script identity installs but keeps the existing client and controller.
    const before = await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL);
    const candidateUrl = new URL('/sw.js?candidate=2', page.url()).href;
    await page.evaluate(async () => { await navigator.serviceWorker.register('/sw.js?candidate=2', { scope: '/' }); });
    await expect.poll(() => page.evaluate(async () => !!(await navigator.serviceWorker.getRegistration('/'))?.waiting)).toBe(true);
    expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistration('/'))?.waiting?.scriptURL)).toBe(candidateUrl);
    expect(await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL)).toBe(before);
    await workerObservation.ready();
    const version = await page.evaluate(async () => {
      const waiting = (await navigator.serviceWorker.getRegistration('/'))!.waiting!;
      const channel = new MessageChannel();
      const response = new Promise<string>(resolve => { channel.port1.onmessage = event => resolve(event.data.workerVersion); });
      waiting.postMessage({ type: 'GET_WORKER_VERSION' }, [channel.port2]);
      return response;
    });
    expect(version).toBeTruthy();
    expect(context.serviceWorkers()).toHaveLength(2);
    // Legacy Workbox 명령과 잘못된 버전은 활성화를 우회하지 못합니다.
    await page.evaluate(async () => {
      const waiting = (await navigator.serviceWorker.getRegistration('/'))!.waiting!;
      waiting.postMessage({ type: 'SKIP_WAITING' });
      waiting.postMessage({ type: 'ACTIVATE_WAITING_WORKER', workerVersion: 'wrong-build-version' });
      const channel = new MessageChannel();
      const ack = new Promise<void>(resolve => { channel.port1.onmessage = () => resolve(); });
      waiting.postMessage({ type: 'GET_WORKER_VERSION' }, [channel.port2]);
      await ack;
    });
    expect(await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL)).toBe(before);
    expect(await page.evaluate(async () => !!(await navigator.serviceWorker.getRegistration('/'))?.waiting)).toBe(true);
    await testInfo.attach('worker-before-activation', { contentType: 'application/json',
      body: Buffer.from(JSON.stringify(await workerObservation.read(), null, 2)) });
    // Require the browser probe to observe the actual candidate, not an empty log.
    await expect.poll(() => browserWorkerEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'versions', versions: expect.arrayContaining([
        expect.objectContaining({ scriptURL: candidateUrl, status: 'installed' }),
      ]) }),
    ]));
    // 실제 version handshake 뒤에만 새 Worker가 controller가 됩니다.
    await page.evaluate(async workerVersion => {
      (await navigator.serviceWorker.getRegistration('/'))!.waiting!.postMessage({ type: 'ACTIVATE_WAITING_WORKER', workerVersion });
    }, version);
    // Keep the same 15-second activation deadline, and include the active/waiting states on failure.
    await expect.poll(() => lifecycle.evaluate(probe => probe.read())).toMatchObject({ current: {
      controller: { scriptURL: candidateUrl, state: 'activated' },
      active: { scriptURL: candidateUrl, state: 'activated' },
    } });
    const candidateObservation = (await workerObservation.read()).find(value => value.url === candidateUrl);
    expect(candidateObservation).toMatchObject({ events: expect.arrayContaining([
      expect.objectContaining({ type: 'message', messageType: 'ACTIVATE_WAITING_WORKER', workerVersion: version }),
      expect.objectContaining({ type: 'skipWaiting' }),
      expect.objectContaining({ type: 'skipWaiting-resolved' }),
    ]) });
    await expect(page.getByRole('button', { name: /\uB85C\uADF8\uC778/ }).first()).toBeVisible();
  } finally {
    await testInfo.attach('worker-browser-lifecycle', { contentType: 'application/json',
      body: Buffer.from(JSON.stringify(browserWorkerEvents, null, 2)) });
    await browserSession.detach();
    await testInfo.attach('worker-activation-events', { contentType: 'application/json', body: Buffer.from(JSON.stringify(await workerObservation.read(), null, 2)) });
    await workerObservation.dispose();
    await testInfo.attach('worker-activation-lifecycle', { contentType: 'application/json',
      body: Buffer.from(JSON.stringify(await lifecycle.evaluate(probe => probe.read()), null, 2)) });
    await lifecycle.evaluate(probe => probe.dispose());
    await lifecycle.dispose();
  }
});
