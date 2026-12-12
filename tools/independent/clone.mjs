// Generate the reviewed installer from the clone without installing into the source tree.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collect } from './pack.mjs';
import { installationRequest } from './configure.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();

try {
  if (!process.env.npm_execpath || Number(process.versions.node.split('.')[0]) < 22) {
    throw Error('Node.js 22 이상에서 npm --prefix tools/independent run check 로 시작하세요.');
  }
  if (git('status', '--porcelain', '--untracked-files=no')) {
    throw Error('추적 파일에 로컬 수정이 있습니다. 변경을 보존하고 깨끗한 복제본에서 실행하세요.');
  }
  const head = git('rev-parse', 'HEAD');
  const files = collect(head);
  const args = process.argv.slice(2);
  const { mode } = installationRequest(args, JSON.parse(files.get('release.json').data).blocked);
  if (mode === 'interactive') throw Error('작업을 선택하세요. check, plan, deploy, android');
  const kit = mkdtempSync(join(tmpdir(), 'household-kit-'));
  for (const [name, file] of files) {
    const destination = resolve(kit, name);
    if (!destination.startsWith(kit + sep)) throw Error('설치 폴더 외부 경로입니다.');
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, file.data, { flag: 'wx', mode: file.mode ?? 0o600 });
  }
  console.log('독립 설치 기준', head);
  const entry = mode === 'android' ? 'android.mjs' : 'setup.mjs';
  const child = spawnSync(process.execPath, [join(kit, entry), ...args], { cwd: kit, stdio: 'inherit' });
  if (child.error) throw child.error;
  process.exitCode = child.status ?? 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
