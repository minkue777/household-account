import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { checkWeb as checkWebConfig, checkPushKey } from '../../web/scripts/project-config.cjs';
export { checkPushKey };

// Keep the original service excluded from personal installation without publishing its settings.
const reserved = new Set([
  // The public example ID and sender number are reserved, too.
  '9d3f3014511a337bdbef488012a8aa65e19a39c635740f2bdb31fc4f263966f0',
  'a0e0a08c37010aa5bd00564c453e7645226222daff0e0b4f621630e8e6f29925',
  'a5766ced658d07e719c5c4690eef05655877c471031576d1b9d21472dc742ade',
  '845e90f5ef37eced19db677c18485415e3ff96423f7697298625e0db7263a064',
]);
function isReserved(value) {
  return reserved.has(createHash('sha256').update(String(value)).digest('hex'));
}

export const json = path => JSON.parse(readFileSync(path, 'utf8'));
export const saveJson = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n');

export function checkProject(project) {
  if (typeof project !== 'string' || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project) ||
    project.startsWith('demo-') || isReserved(project)) {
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
  if (isReserved(number)) throw Error('기존 운영 프로젝트는 사용할 수 없습니다.');
  return checkWebConfig(project, number, web);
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

export function projectSettings({ project, number, web, vapid = '' }) {
  const config = checkWeb(project, number, web);
  checkPushKey(vapid);
  return { projectId: project, web: config, vapidPublicKey: vapid,
    webAppUrl: 'https://' + project + '.web.app/', androidPackageName: 'com.household.account.p' + number };
}

export function saveLocalProject(site, settings) {
  const config = projectSettings(settings);
  const dir = join(site, 'config');
  const path = join(dir, 'project.local.json');
  if (existsSync(path)) {
    const old = json(path);
    if (old.projectId !== config.projectId || old.web?.appId !== config.web.appId ||
        old.webAppUrl !== config.webAppUrl || old.androidPackageName !== config.androidPackageName) {
      throw Error('기존 로컬 설정과 배포 대상이 다릅니다. 별도 복제본을 사용하세요.');
    }
  }
  mkdirSync(dir, { recursive: true });
  saveJson(path, config);
  return path;
}

export function configure(source, site, settings) {
  const { project, number, android, shortcut = '' } = settings;
  const app = android && androidConfig(project, number, android);
  const installUrl = shortcut || json(new URL('../../web/src/features/payment-capture/application/sharedShortcut.json', import.meta.url)).installUrl;
  if (typeof installUrl !== 'string' || !/^https:\/\/www\.icloud\.com\/shortcuts\/[a-f0-9]{32}$/i.test(installUrl)) {
    throw Error('단축어의 iCloud 링크를 확인하세요.');
  }
  saveLocalProject(site, settings);
  if (app) saveJson(join(site, 'config/google-services.json'), app.services);
  const deploy = 'functions/scripts/deploy-firebase.mjs';
  writeFileSync(join(site, deploy), source.files.get(deploy).data.toString('utf8')
    .replaceAll('__PRIVATE_PROJECT__', project).replaceAll('__PRIVATE_NUMBER__', number));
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
