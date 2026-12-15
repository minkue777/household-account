import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pathToFileURL } from 'node:url';
import { buildManifest, checkPushKey, checkWeb, configure, hosting, installationRequest, json, saveJson, saveLocalProject } from './configure.mjs';
import { appLabel, enableApi, ensureSecret, google, installationTarget, ownChannel, ownerIdentity, projectInfo } from './owner.mjs';
import { cleanRevision, collect, prepare } from './source.mjs';

function exec(cwd, binary, args, capture = false) {
  return execFileSync(binary, args, {
    cwd, windowsHide: true, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
    stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
  });
}

function testSettings() {
  const project = 'private-home-qa';
  const number = '987654321002';
  return { project, number, vapid: '',
    web: { apiKey: 'AI' + 'za' + 'x'.repeat(35), projectId: project, messagingSenderId: number,
      appId: '1:' + number + ':web:abcdef012345', authDomain: project + '.firebaseapp.com',
      storageBucket: project + '.firebasestorage.app' } };
}

async function main() {
  if (!process.env.npm_execpath || Number(process.versions.node.split('.')[0]) < 22) {
    throw Error('Node.js 22 이상에서 npm --prefix tools/independent start 를 실행하세요.');
  }
  if (Object.keys(process.env).some(k => /^(HOUSEHOLD_WEB_CONFIG|FIREBASE_TOKEN|FIREBASE_CONFIG|GOOGLE_APPLICATION_CREDENTIALS|CLOUDSDK_AUTH_ACCESS_TOKEN|FIREBASE_CLI_EXPERIMENTS|FIREBASE_CLI_PREVIEWS|FIREBASE_.*_URL|NEXT_PUBLIC_.*|.*_EMULATOR_HOST|GIT_DIR|GIT_WORK_TREE)$/.test(k))) {
    throw Error('외부 인증 파일·에뮬레이터·웹 환경 변수가 없는 개인용 터미널을 사용해 주세요.');
  }
  const request = installationRequest(process.argv.slice(2));
  const revision = cleanRevision();
  const offline = request.mode === 'check';
  const planning = request.mode === 'plan';
  const { directory } = request;
  const project = request.project ?? testSettings().project;
  const profile = directory && join(directory, 'my-project.json');
  const checkout = fileURLToPath(new URL('../../', import.meta.url));
  const localFile = join(checkout, 'config/project.local.json');
  const local = !offline && existsSync(localFile) ? json(localFile) : undefined;
  if (local && (local.projectId !== project || local.web?.projectId !== project ||
      local.webAppUrl !== 'https://' + project + '.web.app/' ||
      local.androidPackageName !== 'com.household.account.p' + local.web.messagingSenderId)) {
    throw Error('다른 프로젝트의 작업 폴더입니다. 해당 프로젝트의 전용 복제본을 사용하세요.');
  }
  const saved = profile && existsSync(profile) ? json(profile) : {};
  if (local) {
    if (saved.web && saved.web.appId !== local.web.appId) throw Error('저장된 앱과 로컬 설정이 일치하지 않습니다.');
    Object.assign(saved, { project, number: local.web.messagingSenderId, web: local.web, vapid: local.vapidPublicKey });
  }
  if (saved.project && saved.project !== project) throw Error('저장된 설정과 선택한 프로젝트 ID가 다릅니다.');
  console.log('독립 설치 기준', revision);
  const source = collect(revision);
  if (request.mode === 'android') {
    if (saved.project !== project) throw Error('먼저 이 프로젝트에 웹을 설치하세요.');
    const configured = join(checkout, 'config/google-services.json');
    const services = existsSync(configured) ? configured : join(directory, 'google-services.json');
    if (!existsSync(services)) {
      throw Error('Firebase에 com.household.account.p' + saved.number + ' 앱을 등록하고 설정 파일을 저장하세요. ' + configured);
    }
    mkdirSync(directory, { recursive: true });
    const site = join(mkdtempSync(join(directory, 'mobile-')), 'site');
    prepare(site, source.files);
    configure(source, site, { ...saved, android: json(services) });
    const android = join(site, 'android');
    const output = join(android, 'app/build/outputs/apk/release');
    console.log('Gradle 빌드 폴더', android);
    // 원본의 서명 설정과 사용자 전역 Gradle 설정의 업데이트 저장소를 상속하지 않습니다.
    const args = [':app:assembleRelease', '-PhouseholdUpdateRepository='];
    if (process.platform === 'win32') {
      exec(android, 'cmd.exe', ['/d', '/c', 'gradlew.bat', ...args]);
    } else {
      exec(android, 'sh', ['./gradlew', ...args]);
    }
    const apk = join(output, 'app-release-unsigned.apk');
    if (!existsSync(apk)) throw Error('Gradle 빌드 결과에서 서명 전 APK를 찾을 수 없습니다.');
    console.log('서명 전 APK', apk);
    console.log('아래 폴더에서 SETUP.md의 APK 서명과 설치 절차를 진행하세요.', output);
    return;
  }

  const work = mkdtempSync(join(tmpdir(), 'household-'));
  const site = join(work, 'site');
  console.log('독립 작업 폴더', work);
  prepare(site, source.files);
  // Isolate Firebase CLI account selection. Only the installing owner's ADC is used.
  process.env.XDG_CONFIG_HOME = join(work, 'firebase-cli');
  process.env.GOOGLE_CLOUD_PROJECT = project;
  process.env.GCLOUD_PROJECT = project;
  process.env.GOOGLE_CLOUD_QUOTA_PROJECT = project;
  process.env.NEXT_TELEMETRY_DISABLED = '1';
  const run = (bin, args, capture) => exec(site, bin, args, capture);
  const npm = (dir, args, capture) => run(process.execPath, [process.env.npm_execpath, '--prefix', dir, ...args], capture);
  const cli = (args, capture) => run(process.execPath, [
    'web/node_modules/firebase-tools/lib/bin/firebase.js', ...args, '--project', project, '--non-interactive',
    ...(capture ? ['--json'] : []),
  ], capture);
  const git = (...args) => run('git', args, true).trim();
  git('init', '--quiet');
  git('config', 'core.autocrlf', 'false');
  console.log('필요한 라이브러리를 준비합니다.');
  const packages = planning ? ['functions'] : ['functions', 'web', 'functions-access-session', 'functions-payment-capture'];
  for (const dir of packages) {
    npm(dir, ['ci', '--prefer-offline', '--no-audit', '--no-fund', '--loglevel=error']);
  }
  const require = createRequire(join(site, 'functions/package.json'));
  let credential, actor, channel, settings;
  if (offline) {
    settings = testSettings();
    channel = 'projects/' + project + '/notificationChannels/12345';
    actor = 'offline-test';
  } else {
    console.log('Google 계정과 프로젝트 소유권을 확인합니다.', 'https://console.firebase.google.com/project/' + project);
    const { applicationDefault } = require('firebase-admin/app');
    credential = applicationDefault();
    try {
      await credential.getAccessToken();
    } catch {
      throw Error('먼저 gcloud auth application-default login 을 실행한 뒤 다시 시작하세요.');
    }
    actor = await ownerIdentity(credential, project);
    const number = await projectInfo(credential, project);
    const user = await google(credential, 'https://www.googleapis.com/oauth2/v3/userinfo');
    const registered = await installationTarget(credential, project, number, saved);
    console.log('소유자', user.email, '· 주소 https://' + project + '.web.app');
    console.log(registered ? '기존 개인 설치 갱신' : '새 개인 설치', '· Android 패키지 com.household.account.p' + number);
    if (planning) {
      console.log('대상 확인 완료. 원격 설정과 데이터는 변경하지 않았습니다.');
      console.log('배포 요청을 받은 경우에만 실행하세요.');
      console.log('npm --prefix tools/independent run deploy -- ' + project + ' --confirm ' + project);
      return;
    }
    const vapid = request.vapid ?? saved.vapid ?? '';
    checkPushKey(vapid);
    const shortcut = saved.shortcut ?? '';
    console.log('전용 프로젝트에서 웹 앱, 데이터베이스 규칙과 색인, 서버, 비밀 키, 이메일 알림 채널을 설정하고 웹을 배포합니다.');
    console.log('기존 배포가 있으면 갱신합니다. 실제 이용량에 따라 Google Cloud 요금이 발생할 수 있습니다.');
    if (await ownerIdentity(credential, project) !== actor) throw Error('소유자가 변경되었습니다.');
    const app = registered ?? JSON.parse(cli(['apps:create', 'WEB', appLabel], true)).result;
    if (!app?.appId?.startsWith('1:' + number + ':web:')) throw Error('웹 앱 등록 상태를 확인하세요.');
    const web = JSON.parse(cli(['apps:sdkconfig', 'WEB', app.appId], true)).result.sdkConfig;
    settings = { project, number, web: checkWeb(project, number, web), vapid, shortcut };
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    console.log('개발용 프로젝트 설정', saveLocalProject(checkout, settings));
    saveJson(profile, settings);
    console.log('개인 프로젝트 설정', profile);
  }
  const template = configure(source, site, settings);
  git('add', '--', '.');
  git('-c', 'user.name=Household', '-c', 'user.email=private@localhost.invalid', 'commit', '-qm', '개인 가계부 설치 ' + revision);
  console.log('웹과 서버를 빌드하고 설치 대상을 검증합니다.');
  npm('web', ['run', 'build']);
  const config = hosting(site, project);
  const result = npm('functions', ['run', 'deploy', '--', '--print-hashes'], true);
  const hashes = JSON.parse(result.slice(result.lastIndexOf('\n{')));
  if (hashes.commitSha !== git('rev-parse', 'HEAD') || git('status', '--porcelain')) throw Error('빌드 중 파일이 변경되었습니다.');
  if (!offline) {
    for (const api of ['monitoring.googleapis.com', 'secretmanager.googleapis.com', 'firebasehosting.googleapis.com']) {
      await enableApi(credential, settings.number, api);
    }
    channel = await ownChannel(credential, project, settings.number);
    await ensureSecret(credential, project, 'SHORTCUT_CREDENTIAL_PEPPER', () => randomBytes(48).toString('base64url'));
    await ensureSecret(credential, project, 'FUND_NAV_RELAY', () => JSON.stringify({ enabled: false }));
  }
  const manifest = buildManifest(template, hashes, actor, channel);
  const manifestPath = join(work, 'release.json');
  saveJson(manifestPath, manifest);
  if (offline) {
    const { verifyCandidate, currentHashes } = await import(pathToFileURL(join(site, 'functions/scripts/deploy-firebase.mjs')).href);
    const { createDeploymentTargetCompatibilityApplication } = require('./lib/platform/delivery-assurance/application/deploymentTargetCompatibilityApplication.js');
    await verifyCandidate(manifest, project, {
      head: git('rev-parse', 'HEAD'), dirty: git('status', '--porcelain'),
      hashes: currentHashes(), compatibility: createDeploymentTargetCompatibilityApplication(project),
    });
    console.log('로컬 검증 완료. Google 로그인 및 원격 배포는 실행하지 않았습니다.');
    console.log('개인 설치 대상 확인 명령은 npm --prefix tools/independent start -- PROJECT_ID 입니다.');
    return;
  }
  console.log('서버를 먼저 배포합니다. 설치에 몇 분 정도 걸릴 수 있습니다.');
  npm('functions', ['run', 'deploy', '--', '--project', project, '--manifest', manifestPath]);
  if (await ownerIdentity(credential, project) !== actor) throw Error('소유자가 변경되었습니다.');
  saveJson(join(site, 'private-hosting.json'), config);
  cli(['deploy', '--only', 'hosting', '--config', 'private-hosting.json']);
  const origin = 'https://' + project + '.web.app';
  for (const path of ['/', '/settings', '/sw.js']) {
    const response = await fetch(origin + path, { redirect: 'error', signal: AbortSignal.timeout(30000) });
    const local = path === '/' ? 'index.html' : path === '/settings' ? 'settings.html' : 'sw.js';
    if (!response.ok || !Buffer.from(await response.arrayBuffer()).equals(readFileSync(join(site, 'web/out', local)))) {
      throw Error('운영 파일 확인 실패 ' + path);
    }
  }
  console.log('설치 완료. 본인 계정으로 로그인해 새 가구를 만드세요.', origin);
  console.log('Android 앱 등록용 패키지 이름: com.household.account.p' + settings.number);
}

main().catch(error => {
  console.error('설치를 완료하지 못했습니다.', error.message);
  process.exitCode = 1;
});
