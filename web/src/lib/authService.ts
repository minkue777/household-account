import {
  getAuth,
  initializeAuth,
  browserLocalPersistence,
  browserSessionPersistence,
  indexedDBLocalPersistence,
  browserPopupRedirectResolver,
  connectAuthEmulator,
  signInWithEmailAndPassword,
  signInWithPopup,
  signInWithCustomToken,
  GoogleAuthProvider,
  signOut,
  onIdTokenChanged,
  User,
} from 'firebase/auth';
import { app } from './firebaseApp';
import { getClientSessionMarker } from '@/composition/clientSessionScope';
import { recordClientStartupTiming } from '@/platform/performance/clientStartupDiagnostics';
import { decodeSignedInUserResolution, type SignedInUserResolution } from '@/features/access-household/application/signedInUserResolution';
import {
  isAndroidHostAvailable,
  requestAndroidHost,
} from '@/platform/android-host/androidHostBridge';
import { withinDeadline } from '@/platform/network/operationDeadline';
import {
  firebaseEmulatorHosts,
  isFirebaseEmulatorTestLoginEnabled,
  shouldConnectFirebaseEmulators,
} from '@/platform/firebase/firebaseEmulatorConfig';

export interface AuthenticatedWebSession {
  user: User;
  signedInUserResolution?: SignedInUserResolution;
}

function createAuth() {
  // 정적 페이지 생성 환경에는 브라우저 저장소와 팝업 처리기가 없습니다.
  if (typeof window === 'undefined') return getAuth(app);
  try {
    // 모바일/Safari는 클릭 전에 인증 iframe을 준비해야 사용자 활성화 안에 창을 엽니다.
    // Android는 Native 로그인을 사용하므로 브라우저 팝업을 준비하지 않습니다.
    return initializeAuth(app, isAndroidHostAvailable()
      ? { persistence: browserLocalPersistence }
      : {
          persistence: [indexedDBLocalPersistence, browserLocalPersistence, browserSessionPersistence],
          popupRedirectResolver: browserPopupRedirectResolver,
        });
  } catch {
    return getAuth(app);
  }
}

const auth = createAuth();

interface FirebaseEmulatorConnectionState {
  auth?: boolean;
}

function connectConfiguredAuthEmulator(): void {
  if (!shouldConnectFirebaseEmulators()) return;
  const runtime = globalThis as typeof globalThis & {
    __householdAccountFirebaseEmulators?: FirebaseEmulatorConnectionState;
  };
  runtime.__householdAccountFirebaseEmulators ??= {};
  if (runtime.__householdAccountFirebaseEmulators.auth) return;

  connectAuthEmulator(
    auth,
    `http://${firebaseEmulatorHosts.auth.host}:${firebaseEmulatorHosts.auth.port}`,
    { disableWarnings: true }
  );
  runtime.__householdAccountFirebaseEmulators.auth = true;
}

connectConfiguredAuthEmulator();

const googleProvider = new GoogleAuthProvider();
const ANDROID_WEB_AUTH_REFRESH_TIMEOUT_MS = 5_000;
const GOOGLE_POPUP_TIMEOUT_MS = 180_000;

async function signInFromAndroidHost(): Promise<AuthenticatedWebSession> {
  const previous = auth.currentUser;
  const marker = getClientSessionMarker();
  const response = await requestAndroidHost('auth.sign-in', {});
  if (auth.currentUser !== previous || getClientSessionMarker() !== marker) throw new Error('SESSION_CHANGED');
  const result = await signInWithCustomToken(auth, response.customToken);
  if (auth.currentUser && auth.currentUser.uid !== result.user.uid) throw new Error('SESSION_CHANGED');
  const hasPrincipal = typeof response.principalUid === 'string';
  const hasResolution = response.signedInUserResolution !== undefined;
  if (!hasPrincipal && !hasResolution) {
    // 구버전 Function 응답은 HouseholdContext의 기존 Membership Command로 fallback합니다.
    return { user: result.user };
  }

  const resolution = decodeSignedInUserResolution(response.signedInUserResolution);
  if (
    !hasPrincipal
    || response.principalUid !== result.user.uid
    || resolution === undefined
  ) {
    await signOut(auth).catch(() => {});
    throw new Error('Android 인증 세션과 Membership 해석 결과가 일치하지 않습니다.');
  }
  return { user: result.user, signedInUserResolution: resolution };
}

/** Android native Firebase 세션을 WebView의 메모리 인증 세션으로 교환합니다. */
export async function restoreAndroidHostAuth(): Promise<AuthenticatedWebSession | null> {
  return isAndroidHostAvailable() ? signInFromAndroidHost() : null;
}

/**
 * Android WebView의 영속 Web Auth 토큰을 서버에서 다시 검증합니다.
 * Web refresh token이 더 이상 유효하지 않을 때만 Native 세션으로 교환합니다.
 */
export async function refreshAndroidWebAuth(
  existingUser: User
): Promise<AuthenticatedWebSession> {
  const marker = getClientSessionMarker();
  const previous = auth.currentUser;
  try {
    await withinDeadline(
      existingUser.getIdToken(true),
      ANDROID_WEB_AUTH_REFRESH_TIMEOUT_MS,
      'ANDROID_WEB_AUTH_REFRESH_TIMEOUT'
    );
    return { user: existingUser };
  } catch {
    if (getClientSessionMarker() !== marker || auth.currentUser !== previous) throw new Error('SESSION_CHANGED');
    const restored = await restoreAndroidHostAuth();
    if (!restored) throw new Error('ANDROID_AUTH_RESTORE_REQUIRED');
    return restored;
  }
}

/** 로그인과 함께 서버가 같은 Principal에서 확정한 Membership 해석 결과를 반환합니다. */
export async function signInWithGoogleSession(): Promise<AuthenticatedWebSession | null> {
  try {
    if (isAndroidHostAvailable()) {
      return await signInFromAndroidHost();
    }
    // iOS PWA의 SDK 팝업에는 Window 핸들이 없어 차단·닫힘이 통지되지 않을 수 있습니다.
    // 대기를 끝내 재시도를 허용하며, 늦게 성공한 유효 인증은 기존 observer가 처리합니다.
    const result = await withinDeadline(
      signInWithPopup(auth, googleProvider, browserPopupRedirectResolver),
      GOOGLE_POPUP_TIMEOUT_MS,
      'GOOGLE_POPUP_TIMEOUT'
    );
    return { user: result.user };
  } catch (error) {
    return null;
  }
}

/**
 * Playwright가 만든 Auth Emulator 계정으로 로그인합니다.
 *
 * demo 프로젝트 + loopback + 명시적인 E2E 모드가 모두 충족될 때만 실행되며,
 * Firebase Auth를 거치므로 운영 인증을 우회하는 세션 주입 기능이 아닙니다.
 */
export async function signInWithEmulatorTestSession(): Promise<AuthenticatedWebSession> {
  if (!isFirebaseEmulatorTestLoginEnabled()) {
    throw new Error('Auth Emulator 테스트 로그인은 로컬 E2E 환경에서만 사용할 수 있습니다.');
  }

  // 이 분기는 demo 프로젝트·loopback·명시적 E2E 모드에서만 실행됩니다.
  // 서로 다른 가구원도 같은 실제 Auth SDK 경로로 로그인해 공동 편집을 검증합니다.
  const email = new URL(window.location.href).searchParams.get('e2eEmail')?.trim()
    || process.env.NEXT_PUBLIC_E2E_TEST_EMAIL?.trim() || '';
  const password = process.env.NEXT_PUBLIC_E2E_TEST_PASSWORD ?? '';
  if (!email || !password) {
    throw new Error('E2E 테스트 계정 환경 변수가 설정되지 않았습니다.');
  }

  const result = await signInWithEmailAndPassword(auth, email, password);
  return { user: result.user };
}

/**
 * 구글 로그인
 */
export async function signInWithGoogle(): Promise<User | null> {
  return (await signInWithGoogleSession())?.user ?? null;
}

/**
 * 로그아웃
 */
export async function logOut(): Promise<void> {
  let logoutError: unknown;
  const previous = auth.currentUser;
  if (isAndroidHostAvailable()) {
    try {
      await requestAndroidHost('auth.sign-out', {});
    } catch (error) {
      logoutError = error;
    }
  }
  if (auth.currentUser !== previous) throw new Error('SESSION_CHANGED');
  try {
    await signOut(auth);
  } catch (error) {
    logoutError ??= error;
  }
  if (logoutError) throw logoutError;
}

/**
 * 현재 사용자 가져오기
 */
export function getCurrentUser(): User | null {
  return auth.currentUser;
}

/**
 * 인증 상태 변경 구독
 */
export function onAuthChange(callback: (user: User | null) => void): () => void {
  // onAuthStateChanged는 같은 사용자의 ID token 갱신을 알리지 않습니다.
  // 장시간 열린 Android WebView에서 token이 교체된 뒤 종료된 Firestore listener를
  // 다시 연결할 수 있도록 token lifecycle까지 포함하는 observer를 사용합니다.
  return onIdTokenChanged(auth, (user) => {
    // 기존 토큰 observer만 관측합니다. 추가 getIdToken/강제 갱신은 하지 않습니다.
    if (user) recordClientStartupTiming('authTokenObserved');
    callback(user);
  });
}
