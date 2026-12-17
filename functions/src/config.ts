import { getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { getMessaging } from 'firebase-admin/messaging';
import { cloudKeyService } from './adapters/firebase/privacy/householdKeys';
import { privacyFirestore } from './adapters/firebase/privacy/householdPrivacy';

const app = getApps()[0] ?? initializeApp();

export const db = privacyFirestore(getFirestore(app), cloudKeyService(
  () => app.options.projectId ?? process.env.GCLOUD_PROJECT ?? process.env.GOOGLE_CLOUD_PROJECT ?? "",
  async () => (await app.options.credential!.getAccessToken()).access_token,
));
export const messaging = getMessaging(app);
export const REGION = 'asia-northeast3';
