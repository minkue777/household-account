// Export only reviewed, tracked build inputs. No checkout, Git history or local secrets.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { finished } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const git = (...args) => execFileSync('git', args, { cwd: root, maxBuffer: 64 * 1024 * 1024 });
const hash = value => createHash('sha256').update(value).digest('hex');
const sourceProject = 'household-account-6f300';
const sourceNumber = '530451947649';
const sourceOrigin = 'https://household-account-app-demo-v1.vercel.app/';
const projectToken = '__PRIVATE_PROJECT__';
const included = [
  /^(?:\.gitignore|\.vercelignore|firebase\.json|firestore\.rules|firestore\.indexes\.json|storage\.rules)$/,
  /^(?:web|functions(?:-access-session|-payment-capture)?)\/package(?:-lock)?\.json$/,
  /^functions-(?:access-session|payment-capture)\/index\.js$/,
  /^functions\/(?:src\/.+\.ts|tsconfig\.json|vitest\.config\.ts)$/,
  /^functions\/scripts\/(?:deploy-firebase|firebase-deploy-scope)\.(?:mjs|d\.mts)$/,
  /^functions\/test\/architecture\/(?:firestore-indexes|firestore-ttl-policy|functions-deployment-codebase|production-dependency-direction|runtime-app-check-boundary)\.test\.ts$/,
  /^tools\/build\/(?:clean-functions-output|copy-functions-contracts|prepare-functions-codebase)\.mjs$/,
  /^contracts\/(?:schemas|fixtures\/operations)\/.+\.json$/,
  /^web\/(?:next-env\.d\.ts|next\.config\.js|postcss\.config\.js|tailwind\.config\.ts|tsconfig\.json|\.gitignore)$/,
  /^web\/scripts\/(?:productionSecurityPolicy|finalize-production-artifact)\.cjs$/,
  /^web\/(?:src|public|worker)\/.+\.(?:tsx?|jsx?|css|json|webmanifest|png|webp|jpe?g|svg|ico|woff2?|ttf|txt)$/,
  /^android\/(?:gradle\.properties|settings\.gradle\.kts|build\.gradle\.kts|gradlew(?:\.bat)?|gradle\/wrapper\/gradle-wrapper\.(?:jar|properties)|app\/(?:build\.gradle\.kts|proguard-rules\.pro|src\/main\/.+\.(?:kt|xml|webp|png|ttf|txt)))$/,
];
function select(name) {
  if (/^web\/src\/app\/(?:.+\/)?route\.[tj]sx?$/.test(name) &&
      !['web/src/app/expenses/[expenseId]/edit/route.ts', 'web/src/app/api/dividend/save/route.ts'].includes(name)) {
    throw Error('정적 배포에 새 경로 처리가 필요합니다. ' + name);
  }
  if (!included.some(rule => rule.test(name))) return false;
  if (!name.startsWith('web/')) return true;
  return !/(?:__tests__\/|\.test\.|\.spec\.|\/route\.ts$)/.test(name);
}

function change(text, before, after) {
  const result = text.replace(before, () => after);
  if (result === text) throw Error('설치본 변환 기준이 변경되었습니다. ' + before);
  return result;
}

function template(name, text) {
  if (name === '.gitignore') text += '\n/web/out/\n/.firebase/\n';
  if (name.endsWith('/firebasePublicConfig.ts')) {
    text = change(text, /\n  : \{[\s\S]*$/, '\n  : __PRIVATE_WEB_CONFIG__;\n');
  }
  if (name.endsWith('/fidEndpointLifecycle.ts')) {
    text = change(text, 'return Platform.isIOSPWA() && Platform.supportsPushNotification();',
      'return Boolean(VAPID_KEY) && Platform.isIOSPWA() && Platform.supportsPushNotification();');
    text = change(text, /const VAPID_KEY = '[^']+';/, "const VAPID_KEY = '__PRIVATE_VAPID__';");
  }
  if (name === 'web/src/types/asset.ts') {
    text = text.replaceAll("'이민규', '이진선', '이지아'", "'본인', '가족'");
  }
  if (name === 'web/next.config.js') {
    text = change(text, 'const nextConfig = {', "const nextConfig = {\n  output: 'export', images: { unoptimized: true },");
    text = change(text, /  async headers\(\) \{[\s\S]*?\n  \},/, '  // The installer publishes the exact static CSP hashes to Hosting.');
  }
  if (name === 'web/scripts/finalize-production-artifact.cjs') {
    text = change(text, "path.join(root, '.next/server')", "path.join(root, 'out')");
    text = change(text, 'const headers = securityHeaders(hashes);',
      "const headers = securityHeaders(hashes);\nfs.writeFileSync(path.join(root, '.next/hosting-headers.json'), JSON.stringify(headers));");
  }
  if (name === 'android/app/build.gradle.kts') {
    text = change(text, sourceOrigin, 'https://__PRIVATE_PROJECT__.web.app/');
    text = change(text, 'applicationId = "com.household.account"', 'applicationId = "com.household.account.p__PRIVATE_NUMBER__"');
    text = change(text, 'val webAppUri = URI(webAppUrl)',
      'require(webAppUrl == "https://__PRIVATE_PROJECT__.web.app/")\nval webAppUri = URI(webAppUrl)');
  }
  if (name === 'android/gradle.properties') {
    text = change(text, /^GOOGLE_WEB_CLIENT_ID=.*$/m, 'GOOGLE_WEB_CLIENT_ID=__PRIVATE_OAUTH__');
  }
  if (name === 'functions/scripts/deploy-firebase.mjs') {
    text = change(text, 'return channel.name === resource &&',
      "return [resource, resource.replace('projects/__PRIVATE_PROJECT__/', 'projects/__PRIVATE_NUMBER__/')].includes(channel.name) &&");
    text = change(text, /headers: \{ authorization: `Bearer \$\{token\.access_token\}` \}/g,
      "headers: { authorization: 'Bearer ' + token.access_token, 'x-goog-user-project': '__PRIVATE_PROJECT__' }");
    // Keep the release gates, but authenticate the operator against their own Google project.
    text = change(text, "JSON.parse(run('gh', ['api', 'user'], true)).login",
      "await (await import('./owner.mjs')).ownerIdentity(applicationDefault(), projectId)");
  }
  if (name === 'functions/src/adapters/firebase/portfolio/firebasePortfolioMarketData.ts') {
    text = change(text, 'if (!raw?.trim())', 'if (!raw?.trim() || raw === \x27{"enabled":false}\x27)');
  }
  if (name === 'functions/package.json' || name === 'web/package.json') {
    const pkg = JSON.parse(text);
    pkg.scripts = Object.fromEntries(Object.entries(pkg.scripts).filter(([key]) =>
      ['build', 'prebuild', 'test:architecture', 'deploy'].includes(key)));
    text = JSON.stringify(pkg, null, 2) + '\n';
  }
  return text.replaceAll(sourceProject, projectToken);
}

export function collect(head) {
  const entries = git('ls-tree', '-r', '-z', head).toString().split('\0').filter(Boolean)
    .map(line => line.match(/^(100644|100755) blob ([0-9a-f]+)\t(.+)$/)).filter(match => match && select(match[3]));
  const input = entries.map(m => m[2]).join('\n') + '\n';
  const blob = execFileSync('git', ['cat-file', '--batch'], { cwd: root, input, maxBuffer: 64 * 1024 * 1024 });
  let pos = 0;
  const files = new Map();
  for (const [, mode, id, name] of entries) {
    const end = blob.indexOf(10, pos);
    const [key, type, size] = blob.toString('ascii', pos, end).split(' ');
    if (key !== id || type !== 'blob') throw Error('Git blob mismatch');
    let data = blob.subarray(end + 1, end + 1 + Number(size));
    pos = end + 2 + Number(size);
    if (!/\.(?:png|webp|jpe?g|ico|jar|woff2?|ttf)$/.test(name)) {
      data = Buffer.from(template(name, data.toString('utf8')));
    }
    files.set('template/' + name, { data, mode: parseInt(mode.slice(-3), 8) });
  }
  const manifest = git('show', head + ':docs/operations/firebase-release-manifest.example.json').toString();
  files.set('manifest.json', { data: Buffer.from(manifest.replaceAll(sourceProject, projectToken)) });
  for (const file of ['README.md', 'start.html', 'install.cmd', 'setup.mjs', 'owner.mjs', 'configure.mjs', 'android.mjs']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    files.set(file, { data: Buffer.from(file.endsWith('.cmd') ? source.replace(/\r?\n/g, '\r\n') : source) });
  }
  files.set('package.json', { data: Buffer.from(JSON.stringify({
    private: true, scripts: { start: 'node setup.mjs', check: 'node setup.mjs --check', android: 'node android.mjs' },
  }, null, 2)) });
  files.set('release.json', { data: Buffer.from(JSON.stringify({
    revision: head, blocked: [sourceProject, sourceNumber].map(hash),
  }, null, 2)) });
  for (const [name, { data }] of files) {
    if ([sourceProject, sourceNumber, sourceOrigin, 'minkue777', '211.37.173.136', 'PRIVATE KEY-----', '이민규', '이진선', '이지아', '또니망고네', '익태송희네']
      .some(value => data.includes(value)) || /AIza[\w-]{35}|G-P93WXQT9WT|@gmail\.com\b/.test(data.toString('utf8'))) {
      throw Error('공유 금지 정보가 남아 있습니다. ' + name);
    }
  }
  return files;
}

export async function pack(destination) {
  const head = git('rev-parse', 'HEAD').toString().trim();
  const files = collect(head);
  const archiver = createRequire(resolve(root, 'web/package.json'))('archiver');
  const archive = archiver('zip', { zlib: { level: 7 } });
  const output = createWriteStream(destination, { flags: 'wx' });
  const done = finished(output);
  archive.on('error', error => output.destroy(error));
  archive.pipe(output);
  for (const [name, { data, mode = 0o644 }] of files) {
    archive.append(data, { name, mode, date: new Date('2026-01-01T00:00:00Z') });
  }
  await Promise.all([archive.finalize(), done]);
  console.log(files.size, hash(readFileSync(destination)), destination);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]?.endsWith('.zip')) throw Error('node tools/independent/pack.mjs <새 파일.zip>');
  await pack(resolve(process.argv[2]));
}
