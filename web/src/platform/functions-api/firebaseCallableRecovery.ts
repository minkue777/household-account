import { getClientSessionMarker, getClientSessionScope } from '@/composition/clientSessionScope';
import { isAndroidHostAvailable } from '@/platform/android-host/androidHostBridge';

export const REMOTE_SESSION_RECOVERED_EVENT =
  'household-account:remote-session-recovered';
export const REMOTE_SESSION_RECOVERY_REQUESTED_EVENT =
  'household-account:remote-session-recovery-requested';

let lastRecoveryRequestAt = 0;

export function requestRemoteSessionRecovery(): void {
  if (
    typeof window === 'undefined'
    || !isAndroidHostAvailable()
    || Date.now() - lastRecoveryRequestAt < 30_000
  ) {
    return;
  }
  lastRecoveryRequestAt = Date.now();
  window.dispatchEvent(new Event(REMOTE_SESSION_RECOVERY_REQUESTED_EVENT));
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return undefined;
  }
  return String((error as { code: unknown }).code);
}

function isAuthenticationFailure(error: unknown): boolean {
  return errorCode(error) === 'functions/unauthenticated';
}

function assertCurrent(marker: object) {
  if (getClientSessionMarker() !== marker) throw new Error('SESSION_CHANGED');
}

// 같은 세션에서 동시에 만료된 요청은 인증만 공유하고, 각각 원래 명령으로 재시도합니다.
let recovering: { marker: object; task: Promise<void> } | undefined;

function recoverAndroidFirebaseSession(marker: object): Promise<void> {
  if (recovering?.marker === marker) return recovering.task;
  const task = restoreSession(marker).finally(() => {
    if (recovering?.task === task) recovering = undefined;
  });
  recovering = { marker, task };
  return task;
}

async function restoreSession(marker: object): Promise<void> {
  const {
    getCurrentUser,
    refreshAndroidWebAuth,
    restoreAndroidHostAuth,
  } = await import('@/lib/authService');

  assertCurrent(marker);
  const scope = getClientSessionScope();
  const currentUser = getCurrentUser();
  if (scope && currentUser && currentUser.uid !== scope.principalUid) throw new Error('SESSION_CHANGED');
  const session = currentUser
    ? await refreshAndroidWebAuth(currentUser)
    : await restoreAndroidHostAuth();
  assertCurrent(marker);
  if (!session?.user) throw new Error('ANDROID_AUTH_RESTORE_REQUIRED');
  const expectedUid = scope?.principalUid ?? currentUser?.uid;
  if (expectedUid && session.user.uid !== expectedUid) throw new Error('SESSION_CHANGED');

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(REMOTE_SESSION_RECOVERED_EVENT));
  }
}

/**
 * Callable 인증이 만료된 Android WebView만 Native 세션으로 한 번 복구한 뒤
 * 같은 envelope를 재전송합니다. Command envelope는 고정 idempotency key를
 * 유지하므로 응답 유실 뒤 재시도도 중복 업무를 만들지 않습니다.
 */
export async function withFirebaseCallableRecovery<T>(
  operation: () => Promise<T>
): Promise<T> {
  const marker = getClientSessionMarker();
  let result: T;
  try {
    result = await operation();
  } catch (error) {
    assertCurrent(marker);
    if (!isAndroidHostAvailable() || !isAuthenticationFailure(error)) throw error;
    try {
      await recoverAndroidFirebaseSession(marker);
      assertCurrent(marker);
      result = await operation();
    } catch (recoveryError) {
      assertCurrent(marker);
      throw recoveryError;
    }
  }
  assertCurrent(marker);
  return result;
}
