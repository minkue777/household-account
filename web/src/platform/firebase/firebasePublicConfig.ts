import type { FirebaseOptions } from 'firebase/app';

const publicConfig = process.env.NEXT_PUBLIC_FIREBASE_CONFIG;
if (!publicConfig) throw new Error('Firebase 웹 설정을 읽을 수 없습니다.');

// Next.js injects the same verified public settings into the app and the worker.
export const firebaseConfig: FirebaseOptions & { projectId: string } = JSON.parse(publicConfig);
