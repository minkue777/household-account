import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createECDH } from 'node:crypto';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { androidConfig, buildManifest, checkProject, checkPushKey, checkWeb } from './configure.mjs';
import { ensureSecret, ownerIdentity, ownChannel, projectInfo } from './owner.mjs';
import { collect } from './pack.mjs';
import { planFirebaseDeployment } from '../../functions/scripts/firebase-deploy-scope.mjs';

const project = 'my-private-home';
const number = '987654321001';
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
const files = collect(head);
const read = name => files.get(name).data.toString('utf8');
const { blocked } = JSON.parse(read('release.json'));

test('설치본에는 앱 소스와 검증용 파일만 들어가고 원래 저장소의 연결 정보와 개인 파일은 제외된다', () => {
  for (const name of files.keys()) {
    assert.doesNotMatch(name, /(?:^|\/)(?:\.git|\.env[^/]*|\.firebaserc|google-services\.json|local\.properties|keystore\.properties|node_modules|.*\.(?:jks|apk|pem|key|p12))$/);
    assert.doesNotMatch(name, /(?:^|\/)\.\.(?:\/|$)|^\/|\\/);
  }
  assert.match(read('template/web/src/platform/firebase/firebasePublicConfig.ts'), /__PRIVATE_WEB_CONFIG__/);
  assert.match(read('template/android/app/build.gradle.kts'), /applicationId = "com.household.account.p__PRIVATE_NUMBER__"/);
  assert.match(read('template/web/src/platform/pwa/fidEndpointLifecycle.ts'), /Boolean\(VAPID_KEY\)/);
  assert.ok(files.has('start.html') && files.has('install.cmd'));
  assert.ok(!files.has('template/web/src/app/api/dividend/save/route.ts'));
  assert.ok(!files.has('template/web/src/app/expenses/[expenseId]/edit/route.ts'));
});

test('원래 운영 ID와 번호, 테스트 ID, 잘못된 ID를 배포 대상으로 받지 않는다', () => {
  for (const value of ['household-account-6f300', 'demo-home', 'abc', '../other', 'x;a-bcd', '-abcde']) {
    assert.throws(() => checkProject(value, blocked));
  }
  const original = '530451947649';
  assert.throws(() => checkWeb(project, original, { ...web, messagingSenderId: original,
    appId: '1:' + original + ':web:abcd' }, blocked));
});

test('웹 설정이 다른 프로젝트를 섞거나 임의 키와 비밀값을 포함하지 않는다', () => {
  for (const field of Object.keys(web)) assert.throws(() => checkWeb(project, number, { ...web, [field]: 'foreign' }, blocked));
  assert.deepEqual(checkWeb(project, number, { ...web, extra: 'ignore' }, blocked), web);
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
  const template = JSON.parse(read('manifest.json').replaceAll('__PRIVATE_PROJECT__', project));
  const hashes = { commitSha: head, artifact: { sha256: 'a'.repeat(64) } };
  const manifest = buildManifest(template, hashes, 'current', name);
  assert.deepEqual(manifest.authorizedActorIds, ['current']);
  assert.throws(() => buildManifest(template, hashes, 'current', name.replace(project, 'foreign')));
  const previous = { record: { commitSha: 'f'.repeat(40), status: 'completed', smoke: { status: 'passed' }, artifact: hashes.artifact } };
  const scope = planFirebaseDeployment({ head, previous, manifest, deployAll: manifest.deployAll }, assert.fail);
  assert.deepEqual(scope.targets.sort(), ['firestore:indexes', 'firestore:rules', 'functions:access-session',
    'functions:default', 'functions:payment-capture', 'storage']);
});
