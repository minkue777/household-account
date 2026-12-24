const workerVersion = process.env.VERCEL_GIT_COMMIT_SHA || require('node:crypto').randomUUID();
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

// 앱은 웹 빌드가 실제 사용하는 원본의 해시가 바뀔 때만 다음 실행용 그림을 받습니다.
function publishStartupArtwork() {
  const dest = path.join(__dirname, 'public/launch/artwork-v1');
  fs.mkdirSync(dest, { recursive: true });
  const manifest = {};
  for (const name of ['night', 'tablet', 'wide', 'illustration']) {
    const bytes = fs.readFileSync(path.join(__dirname, 'src/assets', `startup-${name}.webp`));
    manifest[name] = createHash('sha256').update(bytes).digest('hex');
    fs.writeFileSync(path.join(dest, `${name}.webp`), bytes);
  }
  fs.writeFileSync(`${dest}.json`, JSON.stringify(manifest));
}
const { web, vapidPublicKey } = require('./scripts/project-config.cjs').webProject();
const withPWA = require('next-pwa')({
  dest: 'public',
  // AppProviders registers this worker after the first useful ledger paint.
  // Android WebView must not install the web worker or start its precache.
  register: false,
  skipWaiting: false,
  clientsClaim: true,
  cacheId: 'household-static-v1',
  customWorkerDir: 'worker',
  disable: process.env.NODE_ENV === 'development',
  // Only immutable build assets are prepared atomically at install time.
  additionalManifestEntries: [],
  buildExcludes: [/\.map$/, /\.json$/],
  manifestTransforms: [async entries => ({
    // Let CSS unicode-range select the fonts in use. Only those subsets enter the runtime cache.
    manifest: entries.filter(({ url }) => url.startsWith('/_next/static/') && !url.includes('?')
      && !url.startsWith('/_next/static/media/PretendardVariable.subset.')),
    warnings: [],
  })],
  // The app is online-first. Caching a rendered page here can combine an old
  // client bundle with newly deployed Functions/Firestore contracts.
  cacheStartUrl: false,
  dynamicStartUrl: false,
  runtimeCaching: [
    {
      urlPattern: ({ url, request, sameOrigin }) => sameOrigin
        && request.method === 'GET' && !url.search
        && !request.headers.has('authorization') && !request.headers.has('cookie')
        && (/^\/_next\/static\//.test(url.pathname)
          || /^\/icons\/icon-[0-9]+x[0-9]+\.png$/.test(url.pathname)),
      handler: 'CacheFirst',
      options: {
        cacheName: 'immutable-next-static',
        expiration: { maxEntries: 64, maxAgeSeconds: 7 * 24 * 60 * 60 },
        plugins: [{ cacheWillUpdate: async ({ response }) => response.status === 200
          && !response.headers.has('set-cookie')
          && !/(?:^|,)\s*(?:private|no-store)(?:\s|,|=|$)/i.test(response.headers.get('cache-control') || '')
          ? response : null }],
      },
    },
    // Unmatched requests use the browser's network directly. A catch-all
    // NetworkOnly route extends the old worker's lifetime for long-running
    // reads and can block a requested update despite skipWaiting().
  ],
});

/** @type {import('next').NextConfig} */
const nextConfig = {
  generateBuildId: async () => {
    publishStartupArtwork();
    return workerVersion;
  },
  env: {
    NEXT_PUBLIC_PWA_WORKER_VERSION: workerVersion,
    NEXT_PUBLIC_FIREBASE_EMULATOR_SUITE: process.env.NEXT_PUBLIC_FIREBASE_EMULATOR_SUITE || 'false',
    NEXT_PUBLIC_FIREBASE_CONFIG: JSON.stringify(web),
    NEXT_PUBLIC_WEB_PUSH_KEY: vapidPublicKey,
    NEXT_PUBLIC_E2E_TEST_MODE: process.env.NEXT_PUBLIC_E2E_TEST_MODE || 'false',
  },
  async rewrites() {
    // 기존 홈 화면 아이콘이 시작 이미지를 다시 요청할 때도 같은 완성본을 제공합니다.
    return ['santa', 'sled', 'night', 'brand-v2', 'brand-v3'].map(name => ({
      source: `/launch/${name}-:size(\\d+x\\d+).jpg`,
      destination: '/launch/brand-:size.jpg',
    }));
  },
  async headers() {
    if (process.env.NODE_ENV === 'development') return [];
    return [
      // 버전이 붙은 공용 시작 그림은 다음 실행 시 부제 표시를 위해 다시 받아오지 않습니다.
      {
        source: '/launch/brand-v3-:size(\\d+x\\d+).jpg',
        headers: [{ key: 'Cache-Control', value: 'public, max-age=604800' }],
      },
      {
        source: '/(.*)',
        headers: require('./scripts/productionSecurityPolicy.cjs').securityHeaders(),
      },
    ];
  },
};

module.exports = withPWA(nextConfig);
