import type { User } from 'firebase/auth';
import type { MutableRefObject } from 'react';
import type { SignedInUserResolution } from '@/features/access-household/application/signedInUserResolution';
import { clearSignedInMembershipCache, readSignedInMembershipCache } from '@/features/access-household/application/signedInMembershipCache';
import { isAndroidHostAvailable } from '@/platform/android-host/androidHostBridge';
import { withinDeadline } from '@/platform/network/operationDeadline';
import { markWebAuthCompleted, markWebAuthStarted } from '@/platform/performance/webStartupPerformance';

const INTERACTIVE_AUTH_BOOTSTRAP_TIMEOUT_MS = 180_000;

type AuthServiceModule = typeof import('@/lib/authService');

let authServiceModulePromise: Promise<AuthServiceModule> | undefined;

export function loadAuthService(): Promise<AuthServiceModule> {
  if (authServiceModulePromise === undefined) {
    const loading = import('@/lib/authService').catch((error) => {
      authServiceModulePromise = undefined;
      throw error;
    });
    authServiceModulePromise = loading;
  }
  return authServiceModulePromise;
}

interface AuthObserver {
  activeUserRef: MutableRefObject<User | null>;
  beginAuthAction(): () => boolean;
  activateRemoteSession(): void;
  onListening(): void;
  onError(error: unknown): void;
  applyUser(
    user: User | null,
    prefetchedResolution?: SignedInUserResolution,
    membershipSource?: 'last-verified-cache' | 'authoritative-prefetch',
  ): void;
}

/** 영속 Web 인증을 먼저 관측하고, 필요한 경우에만 Android 인증 결과와 합칩니다. */
export function observeHouseholdAuth({
  activeUserRef, beginAuthAction, activateRemoteSession, onListening, onError, applyUser,
}: AuthObserver) {
  let disposed = false;
  let unsubscribeAuth: (() => void) | undefined;
  let androidBootstrapPending = isAndroidHostAvailable();
  let androidBootstrapStarted = false;
  let observedAndroidUser: User | undefined;

  const startAndroidBootstrap = () => {
    if (disposed || !androidBootstrapPending || androidBootstrapStarted) return;
    androidBootstrapStarted = true;
    const current = beginAuthAction();
    void loadAuthService().then(({ restoreAndroidHostAuth }) => {
      if (!current()) return;
      return withinDeadline(
        restoreAndroidHostAuth(),
        INTERACTIVE_AUTH_BOOTSTRAP_TIMEOUT_MS,
        'ANDROID_AUTH_BOOTSTRAP_TIMEOUT'
      );
    }).then((session) => {
      if (disposed || !androidBootstrapPending || !current()) return;
      markWebAuthCompleted(true);
      androidBootstrapPending = false;
      if (observedAndroidUser && observedAndroidUser.uid !== session?.user.uid) {
        handleAuthChange(observedAndroidUser);
        return;
      }
      const resolvedMembership = session?.signedInUserResolution;
      applyUser(
        session?.user ?? null,
        resolvedMembership,
        resolvedMembership === undefined ? undefined : 'authoritative-prefetch'
      );
    }).catch((error) => {
      if (disposed || !androidBootstrapPending || !current()) return;
      androidBootstrapPending = false;
      if (observedAndroidUser && error instanceof Error && error.message === 'SESSION_CHANGED') {
        handleAuthChange(observedAndroidUser);
        return;
      }
      markWebAuthCompleted(false);
      clearSignedInMembershipCache();
      onError(error);
    });
  };

  const handleAuthChange = (user: User | null) => {
    if (disposed) return;
    if (user && activeUserRef.current?.uid === user.uid) {
      // 토큰 갱신은 같은 세션입니다. 로그아웃을 거친 재로그인은 아래에서 새로 해석합니다.
      activeUserRef.current = user;
      activateRemoteSession();
      return;
    }
    if (user || !androidBootstrapPending) {
      markWebAuthCompleted(true);
    }
    if (androidBootstrapPending) {
      if (user) {
        // Native custom-token 교환 중 signInWithCustomToken이 observer를 먼저
        // 깨울 수 있습니다. 이때 별도 Membership Command를 시작하면 곧 도착할
        // Native의 authoritative resolution과 같은 원격 조회를 중복합니다.
        if (androidBootstrapStarted) {
          observedAndroidUser = user;
          return;
        }
        androidBootstrapPending = false;
      } else {
        startAndroidBootstrap();
        return;
      }
    }
    const cachedResolution = user ? readSignedInMembershipCache(user.uid) : undefined;
    applyUser(
      user,
      cachedResolution,
      cachedResolution ? 'last-verified-cache' : undefined
    );
  };

  markWebAuthStarted();
  void loadAuthService().then(({ onAuthChange }) => {
    if (disposed) return;
    unsubscribeAuth = onAuthChange(handleAuthChange);
    onListening();
  }).catch((error) => {
    if (disposed) return;
    markWebAuthCompleted(false);
    onError(error);
  });

  return () => {
    disposed = true;
    unsubscribeAuth?.();
  };
}
