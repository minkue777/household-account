import type { User } from 'firebase/auth';
import type { RefObject } from 'react';
import { getClientSessionScope } from '@/composition/clientSessionScope';
import { readAdminHouseholdViewSelection } from '@/features/access-household/application/adminHouseholdViewSelection';
import {
  cancelQueuedAuthoritativeMembershipResolution,
  MEMBERSHIP_RESOLUTION_REQUESTED_EVENT,
} from '@/features/access-household/application/membershipResolutionRecovery';
import { clearSignedInMembershipCache } from '@/features/access-household/application/signedInMembershipCache';
import { isAndroidHostAvailable } from '@/platform/android-host/androidHostBridge';

const MEMBERSHIP_RECOVERY_RETRY_BASE_MS = 2_000;
const MEMBERSHIP_RECOVERY_RETRY_MAX_MS = 30_000;

export type RestoreSignedInUserOutcome = 'preserved-transient-failure' | undefined;

/** 권한 재확인 신호를 한 번씩 인수하고 현재 사용자·가구에서만 일시 실패를 재시도합니다. */
export function observeMembershipRecovery(
  activeUserRef: RefObject<User>,
  resolutionGenerationRef: { readonly current: number },
  restore: (user: User) => Promise<RestoreSignedInUserOutcome>,
) {
  let disposed = false;
  let inFlight: number | undefined;
  let retryTimer: number | undefined;
  let attempt = 0;
  let retryUid: string | null = null;

  const cancelRetry = () => {
    if (retryTimer !== undefined) {
      window.clearTimeout(retryTimer);
      retryTimer = undefined;
    }
    attempt = 0;
    retryUid = null;
  };

  const scheduleRetry = (principalUid: string) => {
    if (
      disposed
      || activeUserRef.current?.uid !== principalUid
      || retryTimer !== undefined
    ) {
      return;
    }
    retryUid = principalUid;
    const delay = Math.min(
      MEMBERSHIP_RECOVERY_RETRY_MAX_MS,
      MEMBERSHIP_RECOVERY_RETRY_BASE_MS
        * (2 ** Math.min(attempt, 4))
    );
    attempt += 1;
    const generation = resolutionGenerationRef.current;
    const scope = getClientSessionScope();
    retryTimer = window.setTimeout(() => {
      retryTimer = undefined;
      if (
        disposed
        || resolutionGenerationRef.current !== generation
        || getClientSessionScope() !== scope
        || retryUid !== principalUid
        || activeUserRef.current?.uid !== principalUid
      ) {
        return;
      }
      handleRequest();
    }, delay);
  };

  const handleRequest = () => {
    const user = activeUserRef.current;
    if (
      disposed
      || !user
      || inFlight === resolutionGenerationRef.current
    ) {
      return;
    }
    if (readAdminHouseholdViewSelection() !== null && !isAndroidHostAvailable()) return;

    if (retryUid === user.uid) {
      if (retryTimer !== undefined) {
        window.clearTimeout(retryTimer);
        retryTimer = undefined;
      }
    } else {
      attempt = 0;
    }
    retryUid = user.uid;
    cancelQueuedAuthoritativeMembershipResolution();
    clearSignedInMembershipCache();
    const restoration = restore(user);
    const generation = resolutionGenerationRef.current;
    inFlight = generation;
    void restoration.then((outcome) => {
      if (disposed || resolutionGenerationRef.current !== generation) return;
      cancelQueuedAuthoritativeMembershipResolution();
      if (outcome === 'preserved-transient-failure') {
        scheduleRetry(user.uid);
        return;
      }
      cancelRetry();
    }).finally(() => {
      if (inFlight === generation) inFlight = undefined;
    });
  };

  function reset() {
    cancelRetry();
    cancelQueuedAuthoritativeMembershipResolution();
  }

  window.addEventListener(MEMBERSHIP_RESOLUTION_REQUESTED_EVENT, handleRequest);
  return {
    reset,
    dispose() {
      disposed = true;
      reset();
      window.removeEventListener(MEMBERSHIP_RESOLUTION_REQUESTED_EVENT, handleRequest);
    },
  };
}
