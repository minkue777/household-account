import { createHash } from 'node:crypto';

export async function google(credential, url, body) {
  const quota = process.env.GOOGLE_CLOUD_QUOTA_PROJECT;
  const { access_token } = await credential.getAccessToken();
  const response = await fetch(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: 'Bearer ' + access_token, 'content-type': 'application/json',
      ...(quota && !url.endsWith('/userinfo') && { 'x-goog-user-project': quota }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error', signal: AbortSignal.timeout(30000),
  });
  const result = await response.json();
  if (!response.ok) {
    const hint = url.endsWith('/databases/(default)') ? '기본 Firestore를 만드세요.'
      : url.endsWith('/google.com') ? 'Authentication에서 Google 로그인을 사용 설정하세요.' : '';
    const error = Error(new URL(url).hostname + ' ' + response.status + ' ' +
      (result.error?.message ?? 'Google Cloud 요청 실패') + ' ' + hint);
    error.status = response.status;
    throw error;
  }
  return result;
}

export async function ownerIdentity(credential, projectId) {
  const user = await google(credential, 'https://www.googleapis.com/oauth2/v3/userinfo');
  if (!user.email_verified || !user.email || !user.sub) throw Error('개인 Google 계정으로 로그인해 주세요.');
  const path = 'https://cloudresourcemanager.googleapis.com/v1/projects/' + projectId;
  const resource = await google(credential, path);
  const number = String(resource.projectNumber);
  if (resource.projectId !== projectId || !/^[1-9]\d{5,19}$/.test(number) || resource.parent) {
    throw Error('조직이나 폴더의 권한을 상속하지 않는 개인 프로젝트를 선택하세요.');
  }
  const policy = await google(credential, path + ':getIamPolicy',
    { options: { requestedPolicyVersion: 3 } });
  const owner = 'user:' + user.email;
  const bindings = policy.bindings ?? [];
  if (!bindings.some(b => b.role === 'roles/owner' && !b.condition && b.members.includes(owner))) {
    throw Error('로그인한 Google 계정이 해당 프로젝트의 소유자가 아닙니다.');
  }
  // Google service agents have fixed domains. A matching local part alone proves no ownership.
  const agents = [
    'firebase-rules', 'gcf-admin-robot', 'serverless-robot-prod', 'compute-system',
    'containerregistry', 'gs-project-accounts', 'gcp-sa-firebase', 'gcp-sa-firebaserules',
    'gcp-sa-firebasestorage', 'gcp-sa-firebaseappcheck', 'gcp-sa-firebasehosting',
    'gcp-sa-firestore', 'gcp-sa-artifactregistry', 'gcp-sa-cloudbuild',
    'gcp-sa-cloudscheduler', 'gcp-sa-pubsub', 'gcp-sa-eventarc', 'gcp-sa-fcm',
    'gcp-sa-firebaseextensions', 'gcp-sa-logging', 'gcp-sa-monitoring',
    'gcp-sa-cloudtasks', 'gcp-sa-identitytoolkit', 'gcp-sa-firebaseauth',
  ];
  function permitted(member) {
    if (member === owner) return true;
    if (!member.startsWith('serviceAccount:')) return false;
    const email = member.slice('serviceAccount:'.length);
    return email.endsWith('@' + projectId + '.iam.gserviceaccount.com') ||
      email === projectId + '@appspot.gserviceaccount.com' ||
      email === number + '-compute@developer.gserviceaccount.com' ||
      email === number + '@cloudservices.gserviceaccount.com' ||
      email === number + '@cloudbuild.gserviceaccount.com' ||
      agents.some(agent => email === 'service-' + number + '@' + agent + '.iam.gserviceaccount.com');
  }
  if (bindings.some(b => b.members.some(m => !permitted(m)))) {
    throw Error('다른 사용자의 IAM 권한이 있습니다. 공유 중인 프로젝트 대신 본인의 새 개인 프로젝트를 선택하세요.');
  }
  return 'google-' + createHash('sha256').update(user.sub).digest('hex');
}

export async function projectInfo(credential, project) {
  const info = await google(credential, 'https://firebase.googleapis.com/v1beta1/projects/' + project);
  if (info.projectId !== project || info.state !== 'ACTIVE') throw Error('활성 Firebase 프로젝트가 아닙니다.');
  const billing = await google(credential, 'https://cloudbilling.googleapis.com/v1/projects/' + project + '/billingInfo');
  if (!billing.billingEnabled) throw Error('Firebase Console에서 Blaze 요금제를 설정하세요.');
  const database = await google(credential, 'https://firestore.googleapis.com/v1/projects/' + project + '/databases/(default)');
  if (database.type !== 'FIRESTORE_NATIVE') throw Error('기본 Firestore 데이터베이스가 필요합니다.');
  const auth = 'https://identitytoolkit.googleapis.com/admin/v2/projects/' + project;
  const provider = await google(credential, auth + '/defaultSupportedIdpConfigs/google.com');
  if (!provider.enabled) throw Error('Authentication에서 Google 로그인을 활성화하세요.');
  const authConfig = await google(credential, auth + '/config');
  if (!authConfig.authorizedDomains?.includes(project + '.web.app')) {
    throw Error('Authentication 승인 도메인에 ' + project + '.web.app 을 추가하세요.');
  }
  return String(info.projectNumber);
}

export async function enableApi(credential, number, api) {
  const url = 'https://serviceusage.googleapis.com/v1/projects/' + number + '/services/' + api;
  if ((await google(credential, url)).state === 'ENABLED') return;
  await google(credential, url + ':enable', {});
  for (let attempt = 0; attempt < 30; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 2000));
    if ((await google(credential, url)).state === 'ENABLED') return;
  }
  throw Error(api + ' 활성화 대기 중입니다. 잠시 뒤 다시 실행하세요.');
}

export async function ensureSecret(credential, project, name, createValue) {
  const url = 'https://secretmanager.googleapis.com/v1/projects/' + project + '/secrets';
  const existing = await google(credential, url + '/' + name).catch(error => {
    if (error.status !== 404) throw error;
  });
  if (existing) {
    const version = await google(credential, url + '/' + name + '/versions/latest');
    if (version.state !== 'ENABLED') throw Error(name + '의 최신 버전을 확인하세요.');
    return;
  }
  await google(credential, url + '?secretId=' + name, { replication: { automatic: {} } });
  await google(credential, url + '/' + name + ':addVersion', {
    payload: { data: Buffer.from(createValue()).toString('base64') },
  });
}

export async function ownChannel(credential, project, number) {
  const { email } = await google(credential, 'https://www.googleapis.com/oauth2/v3/userinfo');
  const path = 'projects/' + project;
  const url = 'https://monitoring.googleapis.com/v3/' + path + '/notificationChannels';
  const { notificationChannels = [] } = await google(credential, url);
  const channel = notificationChannels.find(c => c.type === 'email' && c.labels?.email_address === email && c.enabled)
    ?? await google(credential, url, {
      type: 'email', displayName: '모두의 가계부', labels: { email_address: email }, enabled: true,
    });
  if (channel.verificationStatus === 'UNVERIFIED') throw Error('Cloud Monitoring에서 본인 이메일을 인증해 주세요.');
  return channel.name.replace('projects/' + number + '/', path + '/');
}
