const fs = require('node:fs');
const path = require('node:path');
const { inlineScriptHashes, securityHeaders, replaceSecurityHeaderRoutes } = require('./productionSecurityPolicy.cjs');

function filesBelow(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(directory, entry.name);
    return entry.isDirectory() ? filesBelow(file) : [file];
  });
}
const root = path.resolve(__dirname, '..');
const manifestPath = path.join(root, '.next/routes-manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const htmlFiles = filesBelow(path.join(root, '.next/server')).filter(file => file.endsWith('.html'));
if (!htmlFiles.length) throw new Error('STATIC_HTML_MISSING');
// Next가 첫 인라인 스크립트보다 앞에 놓는 스타일시트는 WebKit에서 시작 그림까지 막습니다.
// 설치 앱의 세로 홈에서만 그림을 먼저 준비하고, 첫 스크립트에서 바로 원래 media로 복원합니다.
const home = htmlFiles.find(file => path.basename(file) === 'index.html');
const html = fs.readFileSync(home, 'utf8');
const start = html.indexOf('<body');
const head = html.slice(0, start);
const firstPaint = head.replace(/<link rel="stylesheet"(?= href="\/_next\/static\/css\/)/g,
  '<link rel="stylesheet" data-startup-css media="not all and (display-mode: standalone) and (orientation: portrait) and (max-device-width: 440px)"');
if (start < 0 || firstPaint === head || !html.slice(start).includes('link[data-startup-css]')) {
  throw new Error('STARTUP_STYLESHEET_CONTRACT_INVALID');
}
// Next는 head에 선언한 배경보다 리소스 링크를 먼저 출력합니다.
// HTML이 나뉘어 와도 WebKit이 첫 응답부터 설치 앱의 배경색을 알 수 있게 합니다.
const baseStyle = firstPaint.match(/<style data-startup-base=""[^>]*>[^<]*<\/style>/)?.[0];
const firstLink = firstPaint.indexOf('<link ');
if (!baseStyle || firstLink < 0) throw new Error('STARTUP_BACKGROUND_MISSING');
const earlyHead = firstPaint.replace(baseStyle, '').replace('<link ', baseStyle + '<link ');
fs.writeFileSync(home, earlyHead + html.slice(start));
const hashes = htmlFiles.flatMap(file => inlineScriptHashes(fs.readFileSync(file, 'utf8')));
const headers = securityHeaders(hashes);
if (headers[0].value.length > 14000) throw new Error('CSP_HEADER_TOO_LARGE');
// Next's production router and Vercel's Next adapter consume this manifest after
// the build command returns. Preserve static rendering and authorize exact bytes.
manifest.headers = replaceSecurityHeaderRoutes(manifest.headers, headers);
fs.writeFileSync(manifestPath, JSON.stringify(manifest));

const worker = fs.readFileSync(path.join(root, 'public/sw.js'), 'utf8');
const buildId = fs.readFileSync(path.join(root, '.next/BUILD_ID'), 'utf8').trim();
const messagingWorker = fs.readFileSync(path.join(root, `public/worker-${buildId}.js`), 'utf8');
const firebaseVersion = require('firebase/package.json').version;
if (!/^12\.16\./.test(firebaseVersion)) throw new Error(`UNVERIFIED_WORKER_FIREBASE_SDK:${firebaseVersion}`);
if (!worker.includes(`worker-${buildId}.js`) || !worker.includes('/_next/static/')
  || !messagingWorker.includes(buildId) || !messagingWorker.includes('ACTIVATE_WAITING_WORKER')
  || !messagingWorker.includes('notification-payload.v1')
  || /process\.env\.NEXT_PUBLIC_/.test(messagingWorker)
  || /firebase-(?:app|messaging)-compat\.js|importScripts\([^)]*gstatic/.test(worker + messagingWorker)
  || fs.existsSync(path.join(root, 'public/firebase-messaging-sw.js'))) throw new Error('PWA_ARTIFACT_CONTRACT_INVALID');
const publicDirectory = path.resolve(root, 'public');
for (const entry of fs.readdirSync(publicDirectory, { withFileTypes: true })) {
  if (!entry.isFile() || !/^worker-[A-Za-z0-9-]+\.js(?:\.map|\.LICENSE\.txt)?$/.test(entry.name)
    || entry.name === `worker-${buildId}.js` || entry.name === `worker-${buildId}.js.map` || entry.name === `worker-${buildId}.js.LICENSE.txt`) continue;
  const generatedFile = path.resolve(publicDirectory, entry.name);
  if (path.dirname(generatedFile) !== publicDirectory) throw new Error('PWA_CLEANUP_PATH_INVALID');
  fs.unlinkSync(generatedFile);
}
console.log(`Production artifact verified: ${htmlFiles.length} static HTML files, ${new Set(hashes).size} CSP hashes, Firebase ${firebaseVersion}, one root worker.`);
