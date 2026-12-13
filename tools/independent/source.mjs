// Read only tracked build inputs from one commit. Local files never enter the installer.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const git = (...args) => execFileSync('git', args, { cwd: root, maxBuffer: 64 * 1024 * 1024 });
const included = [
  /^(?:\.gitignore|\.vercelignore|firebase\.json|firestore\.rules|firestore\.indexes\.json|storage\.rules)$/,
  /^(?:web|functions(?:-access-session|-payment-capture)?)\/package(?:-lock)?\.json$/,
  /^functions-(?:access-session|payment-capture)\/index\.js$/,
  /^functions\/(?:src\/.+\.ts|tsconfig\.json|vitest\.config\.ts)$/,
  /^functions\/scripts\/(?:deploy-firebase|firebase-deploy-scope)\.(?:mjs|d\.mts)$/,
  /^functions\/scripts\/project-config\.cjs$/,
  /^functions\/test\/architecture\/(?:firestore-indexes|firestore-ttl-policy|functions-deployment-codebase|production-dependency-direction|runtime-app-check-boundary)\.test\.ts$/,
  /^tools\/build\/(?:clean-functions-output|copy-functions-contracts|prepare-functions-codebase)\.mjs$/,
  /^contracts\/(?:schemas|fixtures\/operations)\/.+\.json$/,
  /^web\/(?:next-env\.d\.ts|next\.config\.js|postcss\.config\.js|tailwind\.config\.ts|tsconfig\.json|\.gitignore)$/,
  /^web\/scripts\/(?:project-config|productionSecurityPolicy|finalize-production-artifact)\.cjs$/,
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
  if (name === 'web/next.config.js') {
    text = change(text, 'const nextConfig = {', "const nextConfig = {\n  output: 'export', images: { unoptimized: true },");
    text = change(text, /  async headers\(\) \{[\s\S]*?\n  \},/, '  // The installer publishes the exact static CSP hashes to Hosting.');
  }
  if (name === 'web/scripts/finalize-production-artifact.cjs') {
    text = change(text, "path.join(root, '.next/server')", "path.join(root, 'out')");
    text = change(text, 'const headers = securityHeaders(hashes);',
      "const headers = securityHeaders(hashes);\nfs.writeFileSync(path.join(root, '.next/hosting-headers.json'), JSON.stringify(headers));");
  }
  if (name === 'functions/scripts/deploy-firebase.mjs') {
    text = change(text, "import { requireProductionProject }", "import { readProjectConfig, requireProductionProject }");
    text = change(text, 'return channel.name === resource &&',
      "return [resource, resource.replace('projects/' + projectId + '/', 'projects/' + readProjectConfig().web.messagingSenderId + '/')].includes(channel.name) &&");
    text = change(text, /headers: \{ authorization: `Bearer \$\{token\.access_token\}` \}/g,
      "headers: { authorization: 'Bearer ' + token.access_token, 'x-goog-user-project': projectId }");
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
  return text;
}

export function cleanRevision() {
  if (git('status', '--porcelain', '--untracked-files=no').length) {
    throw Error('추적 파일에 로컬 수정이 있습니다. 변경을 보존하고 깨끗한 복제본에서 실행하세요.');
  }
  return git('rev-parse', 'HEAD').toString().trim();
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
    files.set(name, { data, mode: parseInt(mode.slice(-3), 8) });
  }
  const manifest = git('show', head + ':docs/operations/firebase-release-manifest.example.json').toString();
  files.set('functions/scripts/owner.mjs', { data: git('show', head + ':tools/independent/owner.mjs') });
  const policy = manifest.replaceAll('household-ci-example', '__PRIVATE_PROJECT__');
  function inspect(name, data) {
    if (/PRIVATE KEY-----|AIza[\w-]{35}|G-[A-Z0-9]{10}\b|@gmail\.com\b|https:\/\/[\w-]+\.vercel\.app\b|https?:\/\/(?!127\.0\.0\.1\b)\d+\.\d+\.\d+\.\d+/.test(data.toString('utf8'))) {
      throw Error('원본 서비스 정보 또는 비밀 키가 남아 있습니다. ' + name);
    }
  }
  inspect('배포 설정', Buffer.from(policy));
  for (const [name, { data }] of files) inspect(name, data);
  return { files, manifest: policy };
}

export function prepare(site, files) {
  mkdirSync(site);
  for (const [name, { data, mode }] of files) {
    const path = resolve(site, name);
    if (!path.startsWith(resolve(site) + sep)) throw Error('설치 폴더 외부 경로입니다.');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data, { flag: 'wx', mode: mode ?? 0o600 });
  }
}
