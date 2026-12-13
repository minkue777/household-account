const { readFileSync } = require('node:fs');
const { join } = require('node:path');

// This is the operator's independent choice of project, never taken from the
// candidate manifest, Firebase CLI account or runtime environment.
function readProjectConfig() {
  let config;
  try {
    config = JSON.parse(readFileSync(join(__dirname, '../../config/project.local.json'), 'utf8'));
  } catch {
    throw new Error('PROJECT_CONFIG_REQUIRED: config/project.local.json 설정을 확인하세요.');
  }
  const { projectId, web } = config ?? {};
  if (typeof projectId !== 'string' || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(projectId) ||
      projectId.startsWith('demo-') || projectId === 'household-ci-example' ||
      web?.projectId !== projectId || web.authDomain !== projectId + '.firebaseapp.com' ||
      ![projectId + '.firebasestorage.app', projectId + '.appspot.com'].includes(web.storageBucket) ||
      !/^[1-9]\d{5,19}$/.test(web.messagingSenderId) ||
      !new RegExp('^1:' + web.messagingSenderId + ':web:[a-f0-9]+$').test(web.appId)) {
    throw new Error('PROJECT_CONFIG_MISMATCH: config/project.local.json의 Firebase 설정을 확인하세요.');
  }
  return { projectId, web };
}

function requireProductionProject(projectId) {
  if (process.env.FIRESTORE_EMULATOR_HOST || process.env.FIREBASE_AUTH_EMULATOR_HOST) throw new Error('PRODUCTION_EMULATOR_MIXED');
  if (!projectId || projectId !== readProjectConfig().projectId) throw new Error('EXPLICIT_PRODUCTION_PROJECT_REQUIRED');
}

function requireOperationsProject(projectId) {
  if (projectId?.startsWith('demo-')) {
    if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error('테스트 프로젝트에는 Emulator가 필요합니다.');
    return;
  }
  requireProductionProject(projectId);
}

module.exports = { readProjectConfig, requireProductionProject, requireOperationsProject };
