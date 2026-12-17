import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { getFirestore } from 'firebase-admin/firestore';

// 계획·검증 함수만 가져올 때는 서버 빌드나 기본 Firebase 앱이 필요하지 않습니다.
export function operationsFirestore(app) {
  const require = createRequire(import.meta.url);
  const privacy = '../lib/adapters/firebase/privacy/householdPrivacy.js';
  if (!existsSync(new URL(privacy, import.meta.url))) {
    process.stderr.write('먼저 npm --prefix functions run build 를 실행해 주세요.\n');
    throw new Error('FUNCTIONS_BUILD_REQUIRED');
  }
  const { privacyFirestore } = require(privacy);
  const { cloudKeyService } = require('../lib/adapters/firebase/privacy/householdKeys.js');
  const service = cloudKeyService(() => app.options.projectId, async () => {
    if (process.env.FIRESTORE_EMULATOR_HOST) throw new Error('PRIVATE_KMS_DISABLED_IN_EMULATOR');
    return (await app.options.credential.getAccessToken()).access_token;
  });
  return privacyFirestore(getFirestore(app), service);
}
