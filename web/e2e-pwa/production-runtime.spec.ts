import { devices, expect, test } from '@playwright/test';
import { observeWorkerActivation } from './worker-activation-observer';
import { createServer, request as httpRequest, type ServerResponse } from 'node:http';

test('[T-PWA-INSTALL-001] 원본 그림과 앱 JS가 오기 전에 곰과 저장된 이름을 함께 표시하고 관리자 조회에는 숨긴다', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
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
    await page.reload({ waitUntil: 'commit' });
    await expect(startup.getByRole('heading', { name: '아침햇살네' })).toBeVisible();
    await expect(startup.locator('.startup-sky-edge')).toBeHidden();
    await expect(startup.locator('.startup-iphone-poster')).toBeHidden();
    await expect(startup.getByText('가계부 · 자산관리')).toBeVisible();
    await expect(startup.locator('.startup-subtitle')).toHaveCSS('font-family', /Pretendard Variable/);
    await expect(startup.locator('img')).toHaveJSProperty('naturalWidth', 0);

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
    release();
  }
});

test('[T-PWA-INSTALL-001] 홈 HTML의 첫 리소스 링크 전부터 설치 앱에 밤하늘 배경색을 적용한다', async ({ page, request }) => {
  const html = await (await request.get('/')).text();
  const firstLink = html.indexOf('<link ');
  expect(firstLink).toBeGreaterThan(0);
  const prefix = html.slice(0, firstLink);
  // 데스크톱 브라우저에서 홈 화면 실행 조건만 바꾸고 실제 빌드의 첫 부분을 그대로 읽습니다.
  await page.setContent(prefix.replaceAll('display-mode: standalone', 'display-mode: browser'));
  await expect(page.locator('html')).toHaveCSS('background-color', 'rgb(6, 25, 68)');
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark');
  await page.setContent(prefix);
  await expect(page.locator('html')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
});

test('[T-PWA-INSTALL-001] iPhone 홈 화면 앱은 시작 그림을 정지 상태로 유지하고 일반 탭은 애니메이션을 재생한다', async ({ browser, baseURL }) => {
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
      const effects = () => startup.evaluate(root => {
        const village = root.querySelector('.startup-village')!;
        const layers = [root, village].flatMap(node => ['::before', '::after']
          .map(side => getComputedStyle(node, side).content));
        const animations = root.getAnimations({ subtree: true }).map(item => (item as CSSAnimation).animationName);
        return { layers, animations: animations.sort() };
      });
      if (standalone) {
        await expect(startup.locator('.startup-iphone-poster')).toBeVisible();
        await expect(startup.locator('.startup-dots')).toBeVisible();
        expect(await effects()).toEqual({ layers: ['none', 'none', 'none', 'none'], animations: [] });
      } else {
        expect((await effects()).animations).toEqual([
          'startup-comet', 'startup-pulse', 'startup-pulse', 'startup-pulse', 'startup-snow', 'village-glints', 'village-lights',
        ]);
      }
    } finally {
      await page.close();
    }
  }
});

test('[T-PWA-INSTALL-001] 설치된 iPhone에서 상태 표시줄 높이나 가구명이 달라도 시작 그림이 움직이지 않는다', async ({ browser, baseURL }) => {
  const screen = { width: 393, height: 852 };
  const positions = [];
  for (const [inset, initialWidth] of [[0, 393], [59, 393], [59, 980], [59, 0]]) {
    const page = await browser.newPage({
      ...devices['iPhone 13'], baseURL, screen, viewport: { width: screen.width, height: screen.height - inset },
      serviceWorkers: 'block', reducedMotion: 'reduce',
    });
    try {
      await page.addInitScript(({ withName, initialWidth }) => {
        Object.defineProperty(navigator, 'standalone', { value: true });
        // WebKit이 첫 인라인 스크립트 실행 후에 창 크기를 확정하는 경우입니다.
        if (initialWidth !== 393) {
          Object.defineProperty(window, 'innerWidth', { configurable: true, value: initialWidth });
          Object.defineProperty(window, 'innerHeight', { configurable: true, value: 0 });
          document.addEventListener('DOMContentLoaded', () => {
            Reflect.deleteProperty(window, 'innerWidth');
            Reflect.deleteProperty(window, 'innerHeight');
          }, { once: true });
        }
        if (withName) localStorage.setItem('household-account.signed-in-membership.v1', JSON.stringify({
          version: 5, principalUid: 'test', resolution: {
            kind: 'membership-found', membership: { householdId: 'test', status: 'active' },
            household: { id: 'test', name: '한 줄로 보여야 하는 아주 긴 가구 이름' },
          },
        }));
      }, { withName: inset > 0, initialWidth });
      await page.route('**/*.js*', route => route.abort());
      const missingPoster = initialWidth === 0;
      if (missingPoster) await page.route('**/launch/brand-*.jpg', route => route.abort());
      // 웹 그림이 뒤늦게 완성될 때 시작 그림이나 가구명이 한 프레임이라도 교체되면 안 됩니다.
      const delayArtwork = initialWidth === 980;
      let releaseArtwork!: () => void;
      const held = new Promise<void>(resolve => { releaseArtwork = resolve; });
      if (delayArtwork) await page.route('**/*.webp', async route => {
        await held;
        await route.continue();
      });
      await page.goto('/', { waitUntil: 'domcontentloaded' });
      const root = page.locator('[data-startup-ios]');
      await expect(page.locator('meta[name="theme-color"][media="(display-mode: standalone)"]')).toHaveAttribute('content', '#061944');
      await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark');
      for (const selector of ['html', 'body']) {
        const canvas = page.locator(selector);
        await expect(canvas).toHaveCSS('background-color', 'rgb(6, 25, 68)');
        await expect(canvas).toHaveCSS('background-image', 'none');
        await expect(canvas).toHaveCSS('transition-duration', '0s');
      }
      await expect(root.getByRole('heading')).toHaveText(inset ? '한 줄로 보여야 하는 아주 긴 가구 이름' : '모두의 가계부');
      await expect(root.getByText('가계부 · 자산관리')).toBeVisible();
      await expect(root).toHaveCSS('height', '852px');
      const sky = root.locator('.startup-sky-edge');
      await expect(sky).toHaveCSS('position', 'fixed');
      await expect(sky).toHaveCSS('background-color', 'rgb(13, 36, 83)');
      await expect(sky).toHaveCSS('background-image', /startup-night/);
      const checkSky = async (offset: number) => {
        expect(await sky.boundingBox()).toEqual({ x: 0, y: 0, width: screen.width, height: 12 });
        // 원본과 인라인 미리보기 모두 같은 위치에 그려집니다.
        await expect(sky).toHaveCSS('background-position-y', `${-offset}px, ${-offset}px`);
      };
      await checkSky(inset);
      const poster = root.locator('.startup-iphone-poster');
      await expect(poster).toHaveCSS('background-image', /launch\/brand-v3-1179x2556\.jpg/);
      if (delayArtwork) {
        await expect(poster).toHaveAttribute('data-startup-name', '한 줄로 보여야 하는 아주 긴 가구 이름');
        await page.evaluate(async () => {
          const image = new Image();
          image.src = '/launch/brand-v3-1179x2556.jpg';
          await image.decode();
        });
        await expect(root.locator('img')).toHaveJSProperty('naturalWidth', 0);
        const before = await page.screenshot({ scale: 'device' });
        releaseArtwork();
        await page.waitForLoadState('load');
        await expect(root.locator('img')).toHaveJSProperty('naturalWidth', 1345);
        expect((await page.screenshot({ scale: 'device' })).equals(before)).toBe(true);
      }
      await page.waitForLoadState('load');
      // DOM 위치가 같아도 기기 글꼴로 다시 그리면 글자 폭과 획이 달라집니다.
      // 상태 표시줄 유무에 따라 실제 화면의 밝은 글자 픽셀을 시작 그림과 대조합니다.
      const frame = await page.screenshot({ scale: 'device' });
      const { bright, changed } = await page.evaluate(async ({ png, inset, fallback }) => {
        const scale = window.devicePixelRatio;
        const width = window.screen.width * scale, height = window.screen.height * scale;
        const strip = async (src: string, offset: number) => {
          const image = new Image();
          image.src = src;
          await image.decode();
          const canvas = document.createElement('canvas');
          canvas.width = width * .5;
          canvas.height = height * .04;
          const ctx = canvas.getContext('2d')!;
          ctx.drawImage(image, -Math.round(width * .25), -Math.round(height * .612) + offset * scale);
          return ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        };
        const visible = await strip('data:image/png;base64,' + png, inset);
        const original = fallback ? null : await strip(`/launch/brand-v3-${width}x${height}.jpg`, 0);
        let bright = 0, changed = 0;
        for (let i = 0; i < visible.length; i += 4) {
          if (visible[i] > 185) bright++;
          if (original && (original[i] > 185) !== (visible[i] > 185)) changed++;
        }
        return { bright, changed };
      }, { png: frame.toString('base64'), inset, fallback: missingPoster });
      expect(bright).toBeGreaterThan(1000);
      if (!missingPoster) expect(changed).toBeLessThan(bright * .02);
      const screenPositions = (insetTop: number) => root.evaluate((element, offset) =>
        ['.startup-illustration', '.startup-title', '.startup-subtitle', '.startup-dots'].map(selector => {
          const rect = element.querySelector(selector)!.getBoundingClientRect();
          return [rect.x + rect.width / 2, rect.y + offset, rect.height];
        }), insetTop);
      positions.push(await screenPositions(inset));

      // JS의 innerWidth만 바꾸면 CSS 미디어 쿼리가 그대로입니다. 기기 규격을 고정하고
      // 실제 웹 창을 줄였다가 복원하면서 화면 위에서 달까지의 거리를 비교합니다.
      if (inset === 0) {
        const session = await page.context().newCDPSession(page);
        const moonTop = async (offset: number) => {
          // Playwright의 CSS 배율 캡처가 임시 창 크기를 복원하지 않도록 CDP로 직접 읽습니다.
          const { data } = await session.send('Page.captureScreenshot', { format: 'png' });
          const top = await page.evaluate(async png => {
            const image = new Image();
            image.src = 'data:image/png;base64,' + png;
            await image.decode();
            const ctx = document.createElement('canvas').getContext('2d')!;
            ctx.canvas.width = 90;
            ctx.canvas.height = 175;
            ctx.drawImage(image, -250, 0, innerWidth, innerHeight);
            const { width, height, data: pixels } = ctx.getImageData(0, 0, 90, 175);
            for (let y = 0; y < height; y++) {
              let yellow = 0;
              for (let x = 0; x < width; x++) {
                const i = (y * width + x) * 4;
                if (pixels[i] > 215 && pixels[i + 1] > 175 && pixels[i + 2] < 216) yellow++;
              }
              if (yellow >= 10) return y;
            }
            throw new Error('달을 찾지 못했습니다.');
          }, data);
          return offset + top;
        };
        const initialMoon = await moonTop(0);
        for (const [width, offset] of [[392, 59], [393, 105], [393, 59]]) {
          const height = screen.height - offset;
          await session.send('Emulation.setDeviceMetricsOverride', {
            width, height, screenWidth: screen.width, screenHeight: screen.height,
            deviceScaleFactor: 3, mobile: true,
          });
          await expect.poll(() => page.evaluate(() => [screen.width, screen.height, innerWidth, innerHeight]))
            .toEqual([screen.width, screen.height, width, height]);
          expect(Math.abs(await moonTop(offset) - initialMoon)).toBeLessThanOrEqual(1);
          await expect(poster).toBeVisible();
          await expect(root).toHaveCSS('height', '852px');
        }
        await checkSky(59);
        expect(await screenPositions(59)).toEqual(positions[0]);

        // 웹 창은 이미 줄었지만 fixed 레이어의 기준 영역은 전체 높이인 첫 프레임입니다.
        await page.evaluate(() => {
          document.body.style.transform = 'translateZ(0)';
          document.body.style.height = '852px';
        });
        expect(Math.abs(await moonTop(59) - initialMoon)).toBeLessThanOrEqual(1);
        expect(await screenPositions(59)).toEqual(positions[0]);
        await page.evaluate(() => {
          document.body.style.removeProperty('transform');
          document.body.style.removeProperty('height');
        });
        expect(Math.abs(await moonTop(59) - initialMoon)).toBeLessThanOrEqual(1);
      }
    } finally {
      await page.close();
    }
  }
  for (const position of positions.slice(1)) expect(position).toEqual(positions[0]);
});

test('[T-PWA-INSTALL-001] iPhone 창 높이까지 늦게 확정돼도 이전 실행과 같은 위치에서 시작한다', async ({ browser, baseURL }) => {
  const screen = { width: 393, height: 852 };
  const page = await browser.newPage({
    ...devices['iPhone 13'], baseURL, screen, viewport: screen, serviceWorkers: 'block', reducedMotion: 'reduce',
  });
  try {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'standalone', { value: true });
      localStorage.setItem('household.pwa.startup-inset.v1', JSON.stringify({ width: 393, height: 852, inset: 59 }));
    });
    await page.route('**/*.js*', route => route.abort());
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    const poster = page.locator('.startup-iphone-poster');
    const expected = { x: 0, y: -59, width: 393, height: 852 };
    expect(await poster.boundingBox()).toEqual(expected);
    const session = await page.context().newCDPSession(page);
    // 상단은 59px로 고정된 채 하단 영역까지 잠깐 줄었다가 돌아오는 경우입니다.
    // 화면 전체의 높이 차이를 상단 여백으로 사용하면 달·곰·제목이 46px씩 움직입니다.
    await page.waitForLoadState('load');
    let first: string | undefined;
    for (const height of [852, 793, 747, 793]) {
      await session.send('Emulation.setDeviceMetricsOverride', {
        width: 393, height, screenWidth: 393, screenHeight: 852, deviceScaleFactor: 3, mobile: true,
      });
      await expect.poll(() => page.evaluate(() => innerHeight)).toBe(height);
      expect(await poster.boundingBox()).toEqual(expected);
      expect(await page.locator('.startup-sky-edge').evaluate(el => getComputedStyle(el).backgroundPositionY))
        .toBe('-59px, -59px');
      const { data } = await session.send('Page.captureScreenshot', {
        format: 'png', captureBeyondViewport: false, clip: { x: 0, y: 0, width: 393, height: 700, scale: 1 },
      });
      first ??= data;
      expect(data === first, `창 높이 ${height}px에서 시작 그림이 달라졌습니다.`).toBe(true);
    }
  } finally {
    await page.close();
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
  const launches = await page.locator('link[rel="apple-touch-startup-image"]').evaluateAll(links =>
    links.map(link => ({ media: link.getAttribute('media'), href: link.getAttribute('href') })));
  expect(launches).toContainEqual({
    media: '(device-width: 390px) and (device-height: 844px) and (-webkit-device-pixel-ratio: 3) and (orientation: portrait)',
    href: '/launch/brand-v3-1170x2532.jpg',
  });
  expect(launches).toHaveLength(14);
  await Promise.all(launches.map(async ({ href, media }) => {
    const [width, height, scale] = media!.match(/\d+/g)!.map(Number);
    const size = `${width * scale}x${height * scale}.jpg`;
    expect(href).toBe(`/launch/brand-v3-${size}`);
    const image = await request.get(href!);
    expect(image.ok()).toBe(true);
    expect(image.headers()['cache-control']).toContain('max-age=604800');
    expect(image.headers()['content-type']).toContain('image/jpeg');
    // 기존 설치본이 저장한 주소에서도 제목 없는 곰 그림을 다시 받지 않아야 합니다.
    const background = await image.body();
    for (const path of [`brand-v2-${size}`, `brand-${size}`, `santa-${size}`, `sled-${size}`, `sled-${size}?v=night-1`, `night-${size}`]) {
      const legacy = await request.get(`/launch/${path}`, { maxRedirects: 0 });
      expect(legacy.status(), path).toBe(200);
      expect((await legacy.body()).equals(background), path).toBe(true);
    }
  }));
  // iOS가 개별 파일만 표시해도 곰·제목·부제·점이 모두 보이는지 실제 픽셀로 확인합니다.
  for (const { href, media } of launches) {
    const [width, height, scale] = media!.match(/\d+/g)!.map(Number);
    const scene = await page.evaluate(async url => {
      const image = new Image();
      image.src = url;
      await image.decode();
      const canvas = document.createElement('canvas');
      const { naturalWidth: width, naturalHeight: height } = image;
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(image, 0, 0);
      // 시스템 글꼴로 내보낸 이전 그림은 부제가 화면 폭의 36%까지 늘어났습니다.
      // Pretendard 580으로 실제 그린 글자의 양끝을 잽니다. 주변의 작은 별은 제외합니다.
      const row = ctx.getImageData(0, height * .612, width, height * .038);
      const columns: number[] = [];
      for (let x = 0; x < width; x++) {
        let ink = 0;
        for (let y = 0; y < row.height; y++) if (row.data[4 * (y * width + x)] > 185) ink++;
        if (ink >= 4) columns.push(x);
      }
      const fraction = (x: number, y: number, w: number, h: number, red = false) => {
        const data = ctx.getImageData(width * x, height * y, width * w, height * h).data;
        let count = 0;
        for (let i = 0; i < data.length; i += 4) {
          if (red ? data[i] > 150 && data[i] - data[i + 1] > 70
            : data[i] > 175 && data[i + 1] > 185 && data[i + 2] > 185) count++;
        }
        return count / (data.length / 4);
      };
      return {
        width, height, moon: ctx.getImageData(.72 * width, .16 * height, 1, 1).data[0],
        hat: fraction(.15, .23, .7, .18, true), title: fraction(.125, .54, .75, .07),
        subtitle: fraction(.125, .615, .75, .04), subtitleWidth: (columns[columns.length - 1] - columns[0]) / width,
        dots: fraction(.4, .90, .2, .045),
      };
    }, href!);
    expect([scene.width, scene.height], href!).toEqual([width * scale, height * scale]);
    expect(scene.moon, href!).toBeGreaterThan(210);
    expect(scene.hat, href!).toBeGreaterThan(.05);
    expect(scene.title, href!).toBeGreaterThan(.10);
    expect(scene.subtitle, href!).toBeGreaterThan(.015);
    expect(scene.subtitleWidth, href!).toBeGreaterThan(.30);
    expect(scene.subtitleWidth, href!).toBeLessThan(.33);
    expect(scene.dots, href!).toBeGreaterThan(.02);
  }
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
