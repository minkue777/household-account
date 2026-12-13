import { ECDH } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { sourceNumber, sourceProject } from './source.mjs';

export const json = path => JSON.parse(readFileSync(path, 'utf8'));
export const saveJson = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n');

export function checkProject(project) {
  if (typeof project !== 'string' || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project) ||
    project.startsWith('demo-') || project === sourceProject) {
    throw Error('기존 운영·테스트 프로젝트는 사용할 수 없습니다. 새 프로젝트 ID를 확인하세요.');
  }
}

export function installationRequest(args) {
  const [command, project, confirmation, confirmedId, push, vapid] = args;
  if (args.length === 1 && command === '--setup') return { mode: 'check' };
  checkProject(project);
  if (command === '--deploy') {
    if (confirmation !== '--confirm' || confirmedId !== project) {
      throw Error('배포 승인 대상이 일치하지 않습니다. --confirm 뒤에 같은 프로젝트 ID를 입력하세요.');
    }
    if (args.length === 6 && push === '--vapid' && vapid) checkPushKey(vapid);
    else if (args.length !== 4) throw Error('웹 푸시를 사용하려면 --vapid 뒤에 공개 키를 입력하세요.');
  } else if (args.length !== 2 || !['--setup', '--android'].includes(command)) {
    throw Error('설치 명령과 프로젝트 ID를 확인하세요.');
  }
  return { mode: command === '--setup' ? 'plan' : command.slice(2), project, vapid, directory: join(homedir(), '.household-account', project) };
}

export function checkWeb(project, number, web) {
  checkProject(project);
  if (!/^[1-9]\d{5,19}$/.test(number) || String(number) === sourceNumber ||
    web.projectId !== project || web.messagingSenderId !== number ||
    !new RegExp('^1:' + number + ':web:[a-f0-9]+$').test(web.appId) ||
    web.authDomain !== project + '.firebaseapp.com' ||
    ![project + '.firebasestorage.app', project + '.appspot.com'].includes(web.storageBucket) ||
    !/^AIza[\w-]{35}$/.test(web.apiKey)) {
    throw Error('Firebase 웹 앱과 프로젝트·저장소가 일치하지 않습니다. Storage 설정을 확인하세요.');
  }
  const { apiKey, authDomain, projectId, storageBucket, messagingSenderId, appId } = web;
  return { apiKey, authDomain, projectId, storageBucket, messagingSenderId, appId };
}

export function checkPushKey(value) {
  if (!value) return;
  try {
    const key = Buffer.from(value, 'base64url');
    if (key.length === 65 && key[0] === 4 && key.toString('base64url') === value &&
        ECDH.convertKey(key, 'prime256v1').equals(key)) return;
  } catch {}
  throw Error('Cloud Messaging의 웹 푸시 공개 키를 확인하세요. 비공개 키를 입력하지 마세요.');
}

export function androidConfig(project, number, googleServices) {
  const packageName = 'com.household.account.p' + number;
  const app = googleServices.client?.find(c => c.client_info?.android_client_info?.package_name === packageName);
  const clientId = app?.oauth_client?.find(c => c.client_type === 3)?.client_id;
  if (googleServices.project_info?.project_id !== project || googleServices.project_info?.project_number !== number ||
      !app?.client_info?.mobilesdk_app_id?.startsWith('1:' + number + ':android:') ||
      !new RegExp('^' + number + '-[a-z0-9]+\\.apps\\.googleusercontent\\.com$').test(clientId)) {
    throw Error('Android 앱 ' + packageName + '의 Google 로그인 설정과 google-services.json을 확인하세요.');
  }
  const key = app.api_key?.[0]?.current_key;
  if (!/^AIza[\w-]{35}$/.test(key) || !/^1:\d+:android:[a-f0-9]+$/.test(app.client_info.mobilesdk_app_id) ||
      ![project + '.firebasestorage.app', project + '.appspot.com'].includes(googleServices.project_info.storage_bucket)) {
    throw Error('Android 앱의 공개 키와 저장소가 올바르지 않습니다.');
  }
  // Whitelist public fields for this client only. Never copy arbitrary JSON or other apps.
  return { clientId, services: {
    project_info: { project_id: project, project_number: number, storage_bucket: googleServices.project_info.storage_bucket },
    client: [{
      client_info: { mobilesdk_app_id: app.client_info.mobilesdk_app_id, android_client_info: { package_name: packageName } },
      oauth_client: [{ client_type: 3, client_id: clientId }], api_key: [{ current_key: key }],
    }], configuration_version: '1',
  } };
}

export function configure(source, site, { project, number, web, vapid = '', android, shortcut = '' }) {
  const config = checkWeb(project, number, web);
  checkPushKey(vapid);
  const app = android && androidConfig(project, number, android);
  const installUrl = shortcut || json(new URL('../../web/src/features/payment-capture/application/sharedShortcut.json', import.meta.url)).installUrl;
  if (typeof installUrl !== 'string' || !/^https:\/\/www\.icloud\.com\/shortcuts\/[a-f0-9]{32}$/i.test(installUrl)) {
    throw Error('단축어의 iCloud 링크를 확인하세요.');
  }
  const values = {
    __PRIVATE_PROJECT__: project, __PRIVATE_NUMBER__: number, __PRIVATE_OAUTH__: app?.clientId ?? '',
    __PRIVATE_VAPID__: vapid, __PRIVATE_WEB_CONFIG__: JSON.stringify(config, null, 2),
  };
  for (const [name, { data }] of source.files) {
    if (!/\.(ts|tsx|mjs|cjs|properties|kts)$/.test(name)) continue;
    const path = join(site, name);
    const original = data.toString('utf8');
    let output = original.replace(/__PRIVATE_[A-Z_]+__/g, key => {
      if (!Object.hasOwn(values, key)) throw Error('설정 항목이 없습니다. ' + key);
      return values[key];
    });
    if (name === 'web/src/app/settings/page.tsx' && !vapid) {
      output = output.replace('{isIOSDevice && <NotificationSettings />}', '');
    }
    if (output !== original) writeFileSync(path, output);
  }
  if (app) saveJson(join(site, 'android/app/google-services.json'), app.services);
  saveJson(join(site, '.firebaserc'), { projects: { default: project } });
  const env = 'LEGACY_MEMBERSHIP_CLAIM_ENABLED=false\nSHORTCUT_CORS_ORIGINS=https://' + project + '.web.app\n' +
    'SHORTCUT_INSTALL_URL=' + installUrl + '\n';
  for (const dir of ['functions', 'functions-payment-capture', 'functions-access-session']) {
    writeFileSync(join(site, dir, '.env.' + project), env);
  }
  return JSON.parse(source.manifest.replaceAll('__PRIVATE_PROJECT__', project));
}

export function buildManifest(template, hashes, actor, channel) {
  const { artifact, ...evidence } = hashes;
  if (!new RegExp('^projects/' + template.firebaseProjectId + '/notificationChannels/[0-9]+$').test(channel)) {
    throw Error('다른 프로젝트의 알림 채널은 사용할 수 없습니다.');
  }
  const releaseId = 'private-' + Date.now() + '-' + hashes.commitSha.slice(0, 10);
  return { ...template, ...evidence, releaseId, deployAll: true, artifacts: [artifact], authorizedActorIds: [actor],
    monitoringChannelReference: channel, compatibility: { ...template.compatibility, releaseId } };
}

export function hosting(site, project) {
  const policy = json(join(site, 'web/.next/hosting-headers.json'));
  const csp = policy.find(h => h.key === 'Content-Security-Policy')?.value;
  if (!csp?.includes("https://asia-northeast3-" + project + ".cloudfunctions.net") ||
      !csp.includes('https://' + project + '.firebaseapp.com') || !csp.includes("'sha256-")) throw Error('웹 보안 설정이 올바르지 않습니다.');
  return { hosting: { site: project, public: 'web/out', cleanUrls: true,
    ignore: ['**/node_modules/**', '**/.*', '**/*.map'],
    headers: [{ source: '**', headers: policy }, { source: '/@(sw|worker-*).js', headers: [{ key: 'Cache-Control', value: 'no-cache' }] }],
    redirects: [{ source: '/expenses/:expenseId/edit', destination: '/?edit=:expenseId', type: 302 }],
  } };
}
