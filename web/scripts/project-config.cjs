const { ECDH } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');

const localProject = resolve(__dirname, '../../config/project.local.json');

// Only these public Firebase fields may reach the page and its service worker.
function checkWeb(project, number, web) {
  if (typeof project !== 'string' || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project) ||
      project.startsWith('demo-') || web?.projectId !== project ||
      typeof number !== 'string' || !/^[1-9]\d{5,19}$/.test(number) || web.messagingSenderId !== number ||
      typeof web.appId !== 'string' || !new RegExp('^1:' + number + ':web:[a-f0-9]+$').test(web.appId) ||
      web.authDomain !== project + '.firebaseapp.com' ||
      ![project + '.firebasestorage.app', project + '.appspot.com'].includes(web.storageBucket) ||
      typeof web.apiKey !== 'string' || !/^AIza[\w-]{35}$/.test(web.apiKey) ||
      (web.measurementId !== undefined && (typeof web.measurementId !== 'string' || !/^G-[A-Z0-9]+$/.test(web.measurementId)))) {
    throw Error('Firebase 웹 앱과 프로젝트·저장소가 일치하지 않습니다. 프로젝트 설정을 확인하세요.');
  }
  const { apiKey, authDomain, projectId, storageBucket, messagingSenderId, appId, measurementId } = web;
  return { apiKey, authDomain, projectId, storageBucket, messagingSenderId, appId, ...(measurementId && { measurementId }) };
}

function checkPushKey(value) {
  if (value === '') return;
  try {
    const key = Buffer.from(value, 'base64url');
    if (key.length === 65 && key[0] === 4 && key.toString('base64url') === value &&
        ECDH.convertKey(key, 'prime256v1').equals(key)) return;
  } catch {}
  throw Error('Cloud Messaging의 웹 푸시 공개 키를 확인하세요. 비공개 키를 입력하지 마세요.');
}

function webProject(env = process.env, file = localProject) {
  if (env.NEXT_PUBLIC_FIREBASE_EMULATOR_SUITE === 'true') {
    const projectId = env.NEXT_PUBLIC_FIREBASE_PROJECT_ID?.trim();
    if (!/^demo-[a-z0-9-]+$/.test(projectId || '')) {
      throw Error('Firebase Emulator Suite는 demo- 접두사의 전용 프로젝트 ID에서만 사용할 수 있습니다.');
    }
    return {
      web: {
        apiKey: 'demo-api-key', projectId, authDomain: projectId + '.firebaseapp.com',
        storageBucket: projectId + '.appspot.com', messagingSenderId: '000000000000', appId: '1:000000000000:web:emulator',
      },
      vapidPublicKey: '',
    };
  }
  let settings;
  try {
    settings = JSON.parse(env.HOUSEHOLD_WEB_CONFIG ?? readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw Error('README의 개인 설치 절차에 따라 config/project.local.json 또는 HOUSEHOLD_WEB_CONFIG를 설정하세요.');
  }
  const web = checkWeb(settings?.projectId, settings?.web?.messagingSenderId, settings?.web);
  const vapidPublicKey = settings.vapidPublicKey ?? '';
  checkPushKey(vapidPublicKey);
  return { web, vapidPublicKey };
}

module.exports = { checkWeb, checkPushKey, webProject };
