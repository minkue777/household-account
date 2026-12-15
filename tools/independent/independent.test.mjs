import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { createECDH } from 'node:crypto';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { androidConfig, buildManifest, checkProject, checkPushKey, checkWeb, configure, installationRequest, projectSettings, saveLocalProject } from './configure.mjs';
import { ensureSecret, installationTarget, ownerIdentity, ownChannel, projectInfo } from './owner.mjs';
import { collect, prepare } from './source.mjs';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planFirebaseDeployment } from '../../functions/scripts/firebase-deploy-scope.mjs';

const project = 'my-private-home';
const number = '987654321002';
const web = { apiKey: 'AI' + 'za' + 'x'.repeat(35), projectId: project, messagingSenderId: number,
  appId: '1:' + number + ':web:abcd', authDomain: project + '.firebaseapp.com',
  storageBucket: project + '.firebasestorage.app' };
const owner = 'owner@example.invalid';
const credential = { getAccessToken: async () => ({ access_token: 'dummy' }) };
const user = { sub: 'abc', email: owner, email_verified: true };
const resource = { projectId: project, projectNumber: number };
const principal = 'user:' + owner;
const head = execFileSync('git', ['rev-parse', 'HEAD'], {
  cwd: fileURLToPath(new URL('../../', import.meta.url)), encoding: 'utf8',
}).trim();
const source = collect(head);
const { files } = source;
const read = name => files.get(name).data.toString('utf8');

test('설치본에는 앱 소스와 검증용 파일만 들어가고 원래 저장소의 연결 정보와 개인 파일은 제외된다', () => {
  for (const name of files.keys()) {
    assert.doesNotMatch(name, /(?:^|\/)(?:\.git|\.env[^/]*|\.firebaserc|google-services\.json|local\.properties|keystore\.properties|node_modules|.*\.(?:jks|apk|pem|key|p12))$/);
    assert.doesNotMatch(name, /(?:^|\/)\.\.(?:\/|$)|^\/|\\/);
  }
  assert.ok(!files.has('config/project.local.json'));
  assert.ok(!files.has('config/google-services.json'));
  assert.ok(files.has('web/scripts/project-config.cjs') && files.has('functions/scripts/project-config.cjs'));
  assert.ok(files.has('functions/scripts/owner.mjs') && files.has('web/package-lock.json'));
  assert.ok(!files.has('package.json') && !files.has('setup.mjs'));
  assert.ok(!files.has('web/src/app/api/dividend/save/route.ts'));
  assert.ok(!files.has('web/src/app/expenses/[expenseId]/edit/route.ts'));
});

test('예약된 ID와 번호, 테스트 ID, 잘못된 ID를 배포 대상으로 받지 않는다', () => {
  for (const value of ['household-ci-example', 'demo-home', 'abc', '../other', 'x;a-bcd', '-abcde']) {
    assert.throws(() => checkProject(value));
  }
  const original = '987654321001';
  assert.throws(() => checkWeb(project, original, { ...web, messagingSenderId: original,
    appId: '1:' + original + ':web:abcd' }));
});

test('웹 설정이 다른 프로젝트를 섞거나 임의 키와 비밀값을 포함하지 않는다', () => {
  for (const field of Object.keys(web)) assert.throws(() => checkWeb(project, number, { ...web, [field]: 'foreign' }));
  assert.deepEqual(checkWeb(project, number, { ...web, extra: 'ignore' }), web);
  checkPushKey('');
  const ecdh = createECDH('prime256v1');
  checkPushKey(ecdh.generateKeys('base64url'));
  assert.throws(() => checkPushKey(ecdh.getPrivateKey('base64url')));
});

test('다른 앱의 Android 설정은 거부하고 같은 프로젝트에서도 해당 앱 공개값만 복사한다', () => {
  const client = { client_info: { mobilesdk_app_id: '1:' + number + ':android:abcd',
    android_client_info: { package_name: 'com.household.account.p' + number } },
    oauth_client: [{ client_type: 3, client_id: number + '-abcd.apps.googleusercontent.com' }],
    api_key: [{ current_key: web.apiKey }] };
  const input = { project_info: { project_id: project, project_number: number, storage_bucket: web.storageBucket },
    client: [{ private_key: 'other' }, { ...client, private_key: 'ignore' }], private_key: 'never' };
  const { services } = androidConfig(project, number, input);
  assert.deepEqual(services.client, [client]);
  assert.ok(!('private_key' in services));
  assert.throws(() => androidConfig(project, number, { ...input, client: [] }));
  assert.throws(() => androidConfig('foreign-home', number, input));
  assert.throws(() => androidConfig(project, '987654321000', input));
});

function mockGoogle(t, respond) {
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.authorization, 'Bearer dummy');
    const result = respond(url, options);
    return result instanceof Response ? result : Response.json(result);
  });
}

test('본인이 소유하며 타인에게 공유하지 않은 독립 프로젝트에서만 설치자로 인증된다', async t => {
  const members = [principal, 'serviceAccount:firebase-adminsdk-abc@' + project + '.iam.gserviceaccount.com',
    'serviceAccount:service-' + number + '@gcp-sa-firebase.iam.gserviceaccount.com'];
  const binding = { role: 'roles/owner', members };
  const info = { ...resource };
  mockGoogle(t, url => url.endsWith('userinfo') ? user : url.endsWith('getIamPolicy') ? { bindings: [binding] } : info);
  assert.match(await ownerIdentity(credential, project), /^google-[0-9a-f]{64}$/);
  for (const bad of ['allUsers', 'user:other@example.invalid', 'group:team@example.invalid', 'serviceAccount:key@foreign.iam.gserviceaccount.com',
    'serviceAccount:service-' + number + '@foreign.iam.gserviceaccount.com']) {
    members.push(bad);
    await assert.rejects(ownerIdentity(credential, project), /IAM/);
    members.pop();
  }
  binding.role = 'roles/editor';
  await assert.rejects(ownerIdentity(credential, project), /소유자/);
  info.parent = { type: 'organization', id: '123' };
  await assert.rejects(ownerIdentity(credential, project), /조직/);
});

test('로그인 도메인이 다르거나 Google 로그인이 꺼져 있으면 시작하지 않는다', async t => {
  const provider = { enabled: true };
  const auth = { authorizedDomains: [project + '.web.app'] };
  mockGoogle(t, url => {
    if (url.endsWith('billingInfo')) return { billingEnabled: true };
    if (url.endsWith('(default)')) return { type: 'FIRESTORE_NATIVE' };
    if (url.endsWith('google.com')) return provider;
    if (url.endsWith('/config')) return auth;
    return { ...resource, state: 'ACTIVE' };
  });
  assert.equal(await projectInfo(credential, project), number);
  auth.authorizedDomains = ['foreign.web.app'];
  await assert.rejects(projectInfo(credential, project), /승인 도메인/);
  provider.enabled = false;
  await assert.rejects(projectInfo(credential, project), /Google 로그인/);
});

test('이미 있는 키는 읽거나 덮어쓰지 않고 접근 거부를 미생성 상태로 오인하지 않는다', async t => {
  let denied = false;
  mockGoogle(t, (url, options) => {
    assert.equal(options.method, 'GET');
    assert.ok(!url.endsWith(':access'));
    if (denied) return Response.json({ error: { message: 'denied' } }, { status: 403 });
    return { state: 'ENABLED' };
  });
  await ensureSecret(credential, project, 'SHORTCUT_CREDENTIAL_PEPPER', assert.fail);
  denied = true;
  await assert.rejects(ensureSecret(credential, project, 'FUND_NAV_RELAY', assert.fail), /403/);
});

test('신규 비밀 키는 정확한 프로젝트에서 한 번만 만든다', async t => {
  const posts = [];
  mockGoogle(t, (url, options) => {
    if (options.method === 'GET') return Response.json({}, { status: 404 });
    posts.push([url, JSON.parse(options.body)]);
    return {};
  });
  await ensureSecret(credential, project, 'FUND_NAV_RELAY', () => '{"enabled":false}');
  const base = 'https://secretmanager.googleapis.com/v1/projects/' + project + '/secrets';
  assert.deepEqual(posts.map(([url]) => url), [base + '?secretId=FUND_NAV_RELAY', base + '/FUND_NAV_RELAY:addVersion']);
  assert.equal(Buffer.from(posts[1][1].payload.data, 'base64').toString(), '{"enabled":false}');
});

test('업데이트는 연결되지 않은 예전 로컬 Git 이력 없이 전 범위를 검증하고 다른 프로젝트 채널을 거부한다', async t => {
  const channel = { type: 'email', enabled: true, labels: { email_address: owner },
    name: 'projects/' + number + '/notificationChannels/42' };
  mockGoogle(t, url => url.endsWith('userinfo') ? user : { notificationChannels: [channel] });
  const name = await ownChannel(credential, project, number);
  const template = JSON.parse(source.manifest.replaceAll('__PRIVATE_PROJECT__', project));
  const hashes = { commitSha: head, artifact: { sha256: 'a'.repeat(64) } };
  const manifest = buildManifest(template, hashes, 'current', name);
  assert.deepEqual(manifest.authorizedActorIds, ['current']);
  assert.throws(() => buildManifest(template, hashes, 'current', name.replace(project, 'foreign')));
  const previous = { record: { commitSha: 'f'.repeat(40), status: 'completed', smoke: { status: 'passed' }, artifact: hashes.artifact } };
  const scope = planFirebaseDeployment({ head, previous, manifest, deployAll: manifest.deployAll }, assert.fail);
  assert.deepEqual(scope.targets.sort(), ['firestore:indexes', 'firestore:rules', 'functions:access-session',
    'functions:default', 'functions:payment-capture', 'storage']);
});

test('복제본의 검사·대상 조회·Android 준비는 배포 요청과 구분하고 대상이 다르면 거부한다', () => {
  assert.throws(() => installationRequest([]));
  assert.equal(installationRequest(['--setup']).mode, 'check');
  const plan = installationRequest(['--setup', project]);
  const android = installationRequest(['--android', project]);
  const deploy = installationRequest(['--deploy', project, '--confirm', project]);
  assert.equal(plan.mode, 'plan');
  assert.equal(android.mode, 'android');
  assert.equal(deploy.mode, 'deploy');
  assert.equal(plan.directory, android.directory);
  assert.equal(deploy.directory, android.directory);
  assert.notEqual(plan.directory, installationRequest(['--setup', 'another-home']).directory);
  for (const args of [
    ['--deploy'], ['--setup', 'household-ci-example'], ['--android', '../other'],
    ['--setup', '--deploy', project], ['--deploy', project], ['--deploy', project, '--confirm', 'another-home'],
    ['--setup', project, '--confirm', project], ['--deploy', project, '--confirm', project, '--force'],
    ['--deploy', project, '--confirm', project, '--vapid', 'invalid'],
  ]) assert.throws(() => installationRequest(args));
});

test('새 프로젝트는 공용 설치본으로 연결하고 기존 프로젝트의 전용 설치본도 보존한다', () => {
  const shared = 'https://www.icloud.com/shortcuts/522229343a564c02b97a837149c583d6';
  const legacy = 'https://www.icloud.com/shortcuts/' + 'b'.repeat(32);
  const siteRoot = mkdtempSync(join(tmpdir(), 'household-shortcut-'));
  const codebases = ['functions', 'functions-payment-capture', 'functions-access-session'];
  const page = 'web/src/app/settings/page.tsx';
  const runtime = 'web/scripts/project-config.cjs';
  const paths = [page, runtime, ...codebases.map(dir => dir + '/package.json')];
  const inputs = new Map(paths.map(name => [name, files.get(name)]));
  for (const shortcut of ['', legacy]) {
    const site = join(siteRoot, shortcut ? 'legacy' : 'shared');
    prepare(site, inputs);
    configure({ files: inputs, manifest: source.manifest }, site, { project, number, web, shortcut });
    assert.match(readFileSync(join(site, page), 'utf8'), /<ShortcutSettings \/>/);
    assert.equal(createRequire(import.meta.url)(join(site, runtime)).webProject({}).web.projectId, project);
    for (const dir of codebases) {
      const env = readFileSync(join(site, dir, '.env.' + project), 'utf8');
      assert.equal(env.match(/^SHORTCUT_INSTALL_URL=(.*)$/m)?.[1], shortcut || shared);
    }
  }
  for (const shortcut of [legacy + '?secret', legacy + '\nKEY=value', legacy.replace('.com', '.com.invalid')]) {
    assert.throws(() => configure(source, siteRoot, { project, number, web, shortcut }), /iCloud/);
  }
});

test('새 프로젝트 검사에서는 앱과 컬렉션 유무만 확인하고 문서 조회나 변경을 하지 않는다', async t => {
  const replies = { webApps: {}, searchApps: {}, listCollectionIds: {} };
  mockGoogle(t, (url, options) => {
    if (url.endsWith('/webApps?pageSize=2') && options.method === 'GET') return replies.webApps;
    if (url.endsWith(':searchApps?pageSize=1') && options.method === 'GET') return replies.searchApps;
    assert.ok(url.endsWith('/documents:listCollectionIds'));
    assert.deepEqual(JSON.parse(options.body), { pageSize: 1 });
    return replies.listCollectionIds;
  });
  const inspect = () => installationTarget(credential, project, number, {});
  assert.equal(await inspect(), null);
  replies.listCollectionIds = { collectionIds: ['occupied'] };
  await assert.rejects(inspect(), /데이터/);
  replies.searchApps = { apps: [{ platform: 'ANDROID' }] };
  await assert.rejects(inspect(), /다른 앱/);
  replies.webApps = { apps: [{ appId: web.appId, displayName: 'other' }] };
  await assert.rejects(inspect(), /다른 웹 앱/);
});

test('개인 설치 갱신은 등록한 웹 앱과 프로젝트 번호가 계속 일치해야 한다', async t => {
  const app = { appId: web.appId, displayName: 'household-private' };
  const response = { apps: [app] };
  mockGoogle(t, (url, options) => {
    assert.equal(options.method, 'GET');
    assert.ok(url.endsWith('/webApps?pageSize=2'));
    return response;
  });
  const inspect = () => installationTarget(credential, project, number, { web, number });
  assert.deepEqual(await inspect(), app);
  response.nextPageToken = 'more';
  await assert.rejects(inspect(), /다른 웹 앱/);
  delete response.nextPageToken;
  response.apps = [{ ...app, appId: web.appId + '00' }];
  await assert.rejects(inspect(), /저장된 앱/);
  response.apps = [];
  await assert.rejects(inspect(), /저장된 앱/);
});

test('복제한 소스에서 새 작업 폴더를 직접 구성하고 원본과 기존 작업 폴더를 보존한다', () => {
  const work = mkdtempSync(join(tmpdir(), 'household-test-'));
  const site = join(work, 'site');
  prepare(site, files);
  const manifest = configure(source, site, { project, number, web });
  const readSite = name => readFileSync(join(site, name), 'utf8');
  assert.equal(manifest.firebaseProjectId, project);
  assert.deepEqual(JSON.parse(readSite('.firebaserc')), { projects: { default: project } });
  const local = JSON.parse(readSite('config/project.local.json'));
  assert.deepEqual(local, { projectId: project, web, vapidPublicKey: '',
    webAppUrl: 'https://' + project + '.web.app/', androidPackageName: 'com.household.account.p' + number });
  assert.deepEqual(projectSettings({ project, number, web, unknown: 'ignore' }), local);
  const server = createRequire(import.meta.url)(join(site, 'functions/scripts/project-config.cjs'));
  assert.equal(server.readProjectConfig().projectId, project);
  assert.throws(() => server.requireProductionProject('wrong-project'), /EXPLICIT_PRODUCTION_PROJECT/);
  assert.doesNotThrow(() => server.requireProductionProject(project));
  for (const file of ['web/src/platform/firebase/firebasePublicConfig.ts', 'web/src/platform/pwa/fidEndpointLifecycle.ts',
    'web/scripts/productionSecurityPolicy.cjs', 'android/app/build.gradle.kts', 'android/gradle.properties']) {
    assert.equal(readSite(file), read(file));
  }
  for (const file of ['gradlew', 'gradlew.bat', 'gradle/wrapper/gradle-wrapper.jar', 'gradle/wrapper/gradle-wrapper.properties']) {
    const path = join(site, 'android', file);
    assert.deepEqual(readFileSync(path), files.get('android/' + file).data, file);
  }
  assert.ok(!existsSync(join(site, 'android/keystore.properties')));
  assert.ok(!existsSync(join(site, 'android/local.properties')));
  assert.ok(!existsSync(join(site, 'config/google-services.json')));
  assert.ok(!existsSync(join(site, 'android/app/google-services.json')));
  const wrong = { ...web, appId: '1:' + number + ':web:98765' };
  assert.throws(() => saveLocalProject(site, { project, number, web: wrong }), /배포 대상/);
  assert.deepEqual(JSON.parse(readSite('config/project.local.json')), local);
  writeFileSync(join(site, '.firebaserc'), 'keep');
  assert.throws(() => prepare(site, files));
  assert.equal(readSite('.firebaserc'), 'keep');
});

test('설치 대상 폴더 바깥의 파일은 만들지 않는다', () => {
  const work = mkdtempSync(join(tmpdir(), 'household-path-'));
  const site = join(work, 'site');
  assert.throws(() => prepare(site, new Map([['../outside', { data: 'bad' }]])), /외부 경로/);
  assert.equal(existsSync(join(work, 'outside')), false);
});
