'use client';

import { clearDeviceLedgerCache } from '@/platform/privacy/deviceLedgerCache';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { User } from 'firebase/auth';
import {
  DEFAULT_HOME_SUMMARY_CONFIG,
  type Household,
  type HouseholdMember,
} from '@/types/household';
import {
  captureLegacySessionCandidate,
  clearLegacySessionCandidate,
  type LegacySessionCandidate,
} from '@/features/access-household/application/legacySessionCandidate';
import {
  clearAdminHouseholdViewSelection,
  readAdminHouseholdViewSelection,
  type AdminHouseholdViewSelection,
} from '@/features/access-household/application/adminHouseholdViewSelection';
import {
  clearClientSessionScope,
  getClientSessionScope,
  isClientSessionWriteBlocked,
  setClientSessionScope,
  setClientSessionWriteBlocked,
} from '@/composition/clientSessionScope';
import { resetClientOptimisticProjections } from '@/composition/resetClientOptimisticProjections';
import { clearPwaRuntimeCaches } from '@/platform/pwa/sessionCache';
import { setHomeProtectionHint } from '@/platform/read-model/protectedHome';
import { prepareDevice, warmDeviceKey } from '@/platform/privacy/deviceBinding';
import {
  OperationDeadlineExceededError,
  withinDeadline,
} from '@/platform/network/operationDeadline';
import {
  isAndroidHostAvailable,
} from '@/platform/android-host/androidHostBridge';
import { Platform } from '@/lib/utils/platform';
import {
  clearSignedInMembershipCache,
  readStartupDeviceHint,
  writeSignedInMembershipCache,
} from '@/features/access-household/application/signedInMembershipCache';
import type { SignedInUserResolution } from '@/features/access-household/application/signedInUserResolution';
import { readStartupHouseholdName } from '@/features/access-household/application/startupHouseholdName';
import { requestAuthoritativeMembershipResolution } from '@/features/access-household/application/membershipResolutionRecovery';
import { isClientStartupInProgress } from '@/platform/performance/clientStartupDiagnostics';
import {
  markWebBootstrapStarted,
  markWebHouseholdCompleted,
  markWebHouseholdStarted,
  markWebMembershipCacheUsed,
  markWebMembershipCompleted,
  markWebMembershipPrefetched,
  markWebMembershipStarted,
} from '@/platform/performance/webStartupPerformance';
import { REMOTE_SESSION_RECOVERED_EVENT } from '@/platform/functions-api/firebaseCallableRecovery';
import { isFirebaseEmulatorTestLoginEnabled } from '@/platform/firebase/firebaseEmulatorConfig';

import {
  householdFromResolution,
  householdToResolutionView,
} from '@/features/access-household/application/householdReadModel';
import {
  HOUSEHOLD_READ_TIMEOUT_MS,
  INITIALIZATION_FAILED_MESSAGE,
  loadInitializedHousehold,
  requiresInitialization,
  SESSION_RESOLUTION_TIMEOUT_MS,
} from '@/features/access-household/application/householdInitialization';

import { useHouseholdProfile } from './household/useHouseholdProfile';
import { loadAuthService, observeHouseholdAuth } from './household/observeHouseholdAuth';
import { observeMembershipRecovery, type RestoreSignedInUserOutcome } from './household/observeMembershipRecovery';
import { createPwaEndpointRegistration } from './household/pwaEndpointRegistration';

markWebBootstrapStarted();

export type HouseholdSessionState =
  | 'resolving'
  | 'signed-out'
  | 'legacy-confirmation'
  | 'first-visit'
  | 'ready'
  | 'error';

export type RemoteSessionStatus = 'connecting' | 'ready' | 'degraded';

interface HouseholdContextType {
  household: Household | null;
  householdKey: string | null;
  isLoading: boolean;
  isAuthenticated: boolean;
  isSessionVerified: boolean;
  remoteSessionStatus: RemoteSessionStatus;
  remoteReadEpoch: number;
  currentMember: HouseholdMember | null;
  sessionState: HouseholdSessionState;
  sessionError: string | null;
  legacyCandidate: LegacySessionCandidate | null;
  adminHouseholdView: AdminHouseholdViewSelection | null;
  signIn: () => Promise<void>;
  retrySession: () => Promise<void>;
  recoverRemoteSession: () => Promise<void>;
  confirmLegacyMembership: () => Promise<void>;
  createHouseholdForSelf: (householdName: string, memberName: string) => Promise<void>;
  joinHouseholdAsSelf: (invitationCode: string, memberName: string, signal: AbortSignal, onPending: () => void) => Promise<void>;
  logout: () => Promise<void>;
  renameMember: (memberId: string, name: string) => Promise<void>;
}

const HouseholdContext = createContext<HouseholdContextType | undefined>(undefined);

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : '가계부 세션을 복원하지 못했습니다.';
}

const TRANSIENT_FIRESTORE_READ_CODES = new Set([
  'aborted',
  'cancelled',
  'deadline-exceeded',
  'network-request-failed',
  'unavailable',
  'firestore/aborted',
  'firestore/cancelled',
  'firestore/deadline-exceeded',
  'firestore/network-request-failed',
  'firestore/unavailable',
  'functions/cancelled',
  'functions/deadline-exceeded',
  'functions/internal',
  'functions/unavailable',
]);

function isTransientHouseholdReadFailure(error: unknown): boolean {
  if (error instanceof OperationDeadlineExceededError) return true;
  if (typeof error !== 'object' || error === null || !('code' in error)) return false;
  return TRANSIENT_FIRESTORE_READ_CODES.has(String((error as { code: unknown }).code));
}

export function HouseholdProvider({ children, sessionEnabled = true }: { children: ReactNode; sessionEnabled?: boolean }) {
  const [sessionState, setSessionState] = useState<HouseholdSessionState>('resolving');
  const [isSessionVerified, setIsSessionVerified] = useState(false);
  const [remoteSessionStatus, setRemoteSessionStatus] =
    useState<RemoteSessionStatus>('connecting');
  const [remoteReadEpoch, setRemoteReadEpoch] = useState(0);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [legacyCandidate, setLegacyCandidate] = useState<LegacySessionCandidate | null>(null);
  const [adminHouseholdView, setAdminHouseholdView] =
    useState<AdminHouseholdViewSelection | null>(null);
  const activeUserRef = useRef<User | null>(null);
  const {
    household, householdKey, currentMember, householdRef, replaceProfile, updateProfile, renameMember,
  } = useHouseholdProfile(activeUserRef);
  const resolutionGenerationRef = useRef(0);
  const sessionGenerationRef = useRef(0);
  const [endpointRegistration] = useState(createPwaEndpointRegistration);

  const beginAuthAction = useCallback(() => {
    const generation = ++resolutionGenerationRef.current;
    const scope = getClientSessionScope();
    return () => resolutionGenerationRef.current === generation && getClientSessionScope() === scope;
  }, []);

  const activateRemoteSession = useCallback(() => {
    const scope = getClientSessionScope();
    if (!scope || scope.principalUid !== activeUserRef.current?.uid || isClientSessionWriteBlocked(scope)) return;
    setIsSessionVerified(true);
    setRemoteSessionStatus('ready');
    setSessionError(null);
    // Token 복구 뒤 이미 error callback으로 종료된 Firestore listener도 새로 엽니다.
    setRemoteReadEpoch((current) => current + 1);
  }, []);

  useEffect(() => {
    const handleRecoveredSession = () => activateRemoteSession();
    window.addEventListener(
      REMOTE_SESSION_RECOVERED_EVENT,
      handleRecoveredSession
    );
    return () => {
      window.removeEventListener(
        REMOTE_SESSION_RECOVERED_EVENT,
        handleRecoveredSession
      );
    };
  }, [activateRemoteSession]);

  const clearResolvedSession = useCallback(() => {
    endpointRegistration.cancel();
    resetClientOptimisticProjections();
    clearClientSessionScope();
    replaceProfile(null, null);
    setAdminHouseholdView(null);
    setIsSessionVerified(false);
    setRemoteSessionStatus('connecting');
  }, [endpointRegistration, replaceProfile]);

  const restoreAdministratorHouseholdView = useCallback(async (
    user: User,
    selection: AdminHouseholdViewSelection,
  ) => {
    const resolutionGeneration = ++resolutionGenerationRef.current;
    setSessionState('resolving');
    setSessionError(null);
    clearResolvedSession();

    try {
      const { getHousehold } = await import('@/lib/householdService');
      if (resolutionGeneration !== resolutionGenerationRef.current) return;
      const token = await user.getIdTokenResult(true);
      if (resolutionGeneration !== resolutionGenerationRef.current) return;
      if (token.claims.systemAdmin !== true) {
        throw new Error('서버에서 확인된 관리자 권한이 없습니다.');
      }
      const loadedHousehold = await withinDeadline(
        getHousehold(selection.householdId),
        HOUSEHOLD_READ_TIMEOUT_MS,
        'HOUSEHOLD_READ_TIMEOUT'
      );
      if (resolutionGeneration !== resolutionGenerationRef.current) return;

      setClientSessionScope({
        sessionGeneration: ++sessionGenerationRef.current,
        principalUid: user.uid,
        householdId: selection.householdId,
        memberId: 'system-administrator',
        accessMode: 'administrator-readonly',
      });
      activateRemoteSession();
      replaceProfile(loadedHousehold, selection.householdId);
      setLegacyCandidate(null);
      setAdminHouseholdView({
        householdId: selection.householdId,
        householdName: loadedHousehold.name || selection.householdName,
      });
      setSessionState('ready');
    } catch (error) {
      if (resolutionGeneration !== resolutionGenerationRef.current) return;
      clearAdminHouseholdViewSelection();
      clearResolvedSession();
      setSessionError(errorMessage(error));
      setSessionState('error');
    }
  }, [activateRemoteSession, clearResolvedSession, replaceProfile]);

  const restoreSignedInUser = useCallback(async (
    user: User,
    candidate?: LegacySessionCandidate,
    prefetchedResolution?: SignedInUserResolution,
    options: {
      preserveResolvedSession?: boolean;
      membershipSource?: 'last-verified-cache' | 'authoritative-prefetch';
      startupDevice?: ReturnType<typeof warmDeviceKey>;
      joiningDevice?: { householdId: string; memberId: string; code: string };
    } = {}
  ): Promise<RestoreSignedInUserOutcome> => {
    const resolutionGeneration = ++resolutionGenerationRef.current;
    const previous = getClientSessionScope();
    const preservedScope =
      options.preserveResolvedSession && previous?.principalUid === user.uid
      && previous.accessMode === 'member' && previous.householdId === householdRef.current?.id
        ? previous : undefined;
    setSessionError(null);
    if (preservedScope) {
      setClientSessionWriteBlocked(preservedScope, true);
    } else {
      setSessionState('resolving');
      clearResolvedSession();
    }
    let expectedScope = preservedScope;
    const isCurrentAttempt = () =>
      resolutionGeneration === resolutionGenerationRef.current && activeUserRef.current?.uid === user.uid;
    const current = () => isCurrentAttempt() && getClientSessionScope() === expectedScope;
    const preserveReadOnly = () => {
      setSessionState('ready');
      setRemoteSessionStatus('degraded');
      setSessionError('가계부 연결을 확인하지 못했습니다. 편집하려면 다시 시도해 주세요.');
    };

    try {
      let resolution: SignedInUserResolution;
      if (prefetchedResolution !== undefined) {
        resolution = prefetchedResolution;
        if (options.membershipSource === 'last-verified-cache') {
          markWebMembershipCacheUsed();
        } else {
          markWebMembershipPrefetched();
        }
      } else {
        markWebMembershipStarted();
        try {
          const { householdCommands } = await import(
            '@/features/access-household/application/householdCommands'
          );
          if (!current()) return;
          resolution = await withinDeadline(
            householdCommands.resolveSignedInUser(),
            SESSION_RESOLUTION_TIMEOUT_MS,
            'SESSION_RESOLUTION_TIMEOUT'
          );
          if (current()) markWebMembershipCompleted(true);
        } catch (error) {
          if (current()) markWebMembershipCompleted(false);
          throw error;
        }
      }
      if (!current()) return;

      if (resolution.kind === 'first-visit-required') {
        clearSignedInMembershipCache();
        clearResolvedSession();
        if (candidate && resolution.legacyClaimEnabled !== false) {
          setLegacyCandidate(candidate);
          setSessionState('legacy-confirmation');
        } else {
          if (resolution.legacyClaimEnabled === false) clearLegacySessionCandidate();
          setLegacyCandidate(null);
          setSessionState('first-visit');
        }
        return;
      }

      const membership = resolution.membership;
      const resolvedSelf: HouseholdMember = {
        id: membership.memberId,
        name: membership.displayName,
        aggregateVersion: membership.aggregateVersion,
      };
      if (!preservedScope || preservedScope.householdId !== membership.householdId
        || preservedScope.memberId !== membership.memberId) {
        if (preservedScope) {
          setSessionState('resolving');
          clearResolvedSession();
        }
        setClientSessionScope({
          sessionGeneration: ++sessionGenerationRef.current,
          principalUid: user.uid,
          householdId: membership.householdId,
          memberId: membership.memberId,
          accessMode: 'member',
        });
      }
      const scope = getClientSessionScope();
      if (!scope) throw new Error('인증된 가구 세션이 필요합니다.');
      expectedScope = scope;

      const applyHousehold = (
        loadedHousehold: Household,
        persist = true,
        forcePersist = false
      ) => {
        if (!current()) return;
        const { self, nextHousehold, householdChanged } = updateProfile(
          loadedHousehold, resolvedSelf, membership.householdId
        );
        prepareDevice(scope, nextHousehold.devicePilot, options.startupDevice);
        setLegacyCandidate(null);
        clearLegacySessionCandidate();
        if (persist && (householdChanged || forcePersist)) {
          writeSignedInMembershipCache(user.uid, {
            kind: 'membership-found',
            membership: {
              ...membership,
              displayName: self.name,
              aggregateVersion: self.aggregateVersion,
            },
            household: householdToResolutionView(nextHousehold),
          });
        }
        if (isClientSessionWriteBlocked(scope)) {
          setClientSessionWriteBlocked(scope, false);
          activateRemoteSession();
        }
        setSessionState('ready');
        endpointRegistration.schedule(scope);
      };

      const prefetchedHousehold = householdFromResolution(resolution);
      const needsInitialization = prefetchedHousehold && requiresInitialization(prefetchedHousehold);
      const resolvedHousehold = needsInitialization
        ? await loadInitializedHousehold(scope, isCurrentAttempt, prefetchedHousehold)
        : prefetchedHousehold;
      if (!current()) return;
      const restoredFromCache =
        options.membershipSource === 'last-verified-cache' && !needsInitialization;
      if (!restoredFromCache && resolvedHousehold === undefined) {
        // 구형/축약 응답도 scope는 보존하고 표시 metadata는 아래 서버 read로 보강합니다.
        writeSignedInMembershipCache(user.uid, resolution);
      }
      const initialHousehold = resolvedHousehold ?? {
        id: membership.householdId,
        name: '우리집',
        createdAt: new Date(0),
        homeSummaryConfig: DEFAULT_HOME_SUMMARY_CONFIG,
        members: [resolvedSelf],
      };
      setClientSessionWriteBlocked(scope, false);
      activateRemoteSession();
      const joining = options.joiningDevice;
      if (joining && joining.householdId === scope.householdId && joining.memberId === scope.memberId) {
        // 승인된 가입 요청에 한해 같은 코드를 메모리에서 이어 씁니다. 연결이 끝난 다음 홈을 엽니다.
        prepareDevice(scope, true);
        const { joinDeviceInvitation } = await import('@/platform/privacy/deviceInvitation');
        if (!current()) return;
        try {
          await joinDeviceInvitation(scope, joining.code, new AbortController().signal);
        } catch {
          // 가입은 이미 완료됐습니다. 홈의 기존 가구원 연결 안내에서 새 코드로 이어갈 수 있습니다.
          if (current()) setSessionError('가입은 완료됐습니다. 새 초대 코드로 이 기기를 연결해 주세요.');
        }
        if (!current()) return;
      }
      const persist = !restoredFromCache && resolvedHousehold !== undefined;
      applyHousehold(
        preservedScope === scope && !resolvedHousehold && householdRef.current
          ? householdRef.current : initialHousehold,
        persist,
        persist
      );

      const needsBackgroundHouseholdRefresh = restoredFromCache || resolvedHousehold === undefined;
      if (!needsBackgroundHouseholdRefresh) {
        setHomeProtectionHint(scope, initialHousehold.protectedHome === true);
        return;
      }

      // 저장된 scope로 원장 읽기를 즉시 시작하고, 표시용 가구 메타데이터만 병렬 갱신합니다.
      markWebHouseholdStarted();
      const refresh = loadInitializedHousehold(scope, isCurrentAttempt);
      // 이전 버전이 남긴 캐시에 표시가 없을 때만 이미 시작한 가구 조회 결과를 함께 씁니다.
      setHomeProtectionHint(scope, initialHousehold.protectedHome
        ?? refresh.then(house => house?.protectedHome === true, () => false));
      void refresh
        .then((initialized) => {
          if (!initialized || !current()) return;
          // 이전 로그인 뒤 암호화된 가구도 이번 세션의 검색부터 서버 조회를 사용합니다.
          setHomeProtectionHint(scope, initialized.protectedHome === true);
          markWebHouseholdCompleted(true);
          applyHousehold(initialized);
        })
        .catch((error) => {
          if (!current()) return;
          markWebHouseholdCompleted(false);
          if (error instanceof Error && error.message === INITIALIZATION_FAILED_MESSAGE) {
            clearSignedInMembershipCache();
            clearResolvedSession();
            setSessionError(error.message);
            setSessionState('error');
            return;
          }
          if (isTransientHouseholdReadFailure(error)) {
            if (isClientSessionWriteBlocked(scope)) preserveReadOnly();
            return;
          }
          setClientSessionWriteBlocked(scope, true);
          clearSignedInMembershipCache();
          requestAuthoritativeMembershipResolution();
        });
    } catch (error) {
      if (!current()) return;
      if (
        preservedScope && expectedScope === preservedScope
        && isTransientHouseholdReadFailure(error)
      ) {
        // 권한 오류 뒤 재해석이 일시적으로 실패해도 현재 화면은 유지합니다.
        // 실제 가구 접근 권한은 계속 Firestore rules와 Functions에서 검증합니다.
        preserveReadOnly();
        return 'preserved-transient-failure';
      }
      if (!isTransientHouseholdReadFailure(error)) {
        clearSignedInMembershipCache();
      }
      clearResolvedSession();
      setSessionError(errorMessage(error));
      setSessionState('error');
    }
  }, [activateRemoteSession, clearResolvedSession, endpointRegistration, householdRef, updateProfile]);

  useEffect(() => {
    if (!sessionEnabled) return;
    const recovery = observeMembershipRecovery(
      activeUserRef,
      resolutionGenerationRef,
      (user) => restoreSignedInUser(user, captureLegacySessionCandidate(), undefined, {
        preserveResolvedSession: true,
      })
    );
    const returningHome = window.location.pathname === '/' && !!readStartupHouseholdName();
    let startupDevice = returningHome ? warmDeviceKey(readStartupDeviceHint()) : undefined;
    const stopObserving = observeHouseholdAuth({
      activeUserRef,
      beginAuthAction,
      activateRemoteSession,
      onListening() {
        setRemoteSessionStatus((current) => current === 'degraded' ? 'connecting' : current);
      },
      onError(error) {
        startupDevice = undefined;
        clearResolvedSession();
        setSessionError(errorMessage(error));
        setSessionState('error');
      },
      applyUser(user, prefetchedResolution, membershipSource) {
        // 최초 인증 시도에서만 사용합니다. 재로그인에는 같은 회원이라도 다른 키를 만듭니다.
        const firstDevice = startupDevice;
        startupDevice = undefined;
        recovery.reset();
        if (!user || !prefetchedResolution) clearSignedInMembershipCache();
        if (!user || (activeUserRef.current && activeUserRef.current.uid !== user.uid)) {
          void clearDeviceLedgerCache();
        }
        activeUserRef.current = user;
        if (!user) {
          resolutionGenerationRef.current += 1;
          clearResolvedSession();
          setLegacyCandidate(null);
          setSessionError(null);
          setSessionState('signed-out');
          return;
        }
        const adminSelection = readAdminHouseholdViewSelection();
        if (adminSelection !== null && !isAndroidHostAvailable()) {
          void restoreAdministratorHouseholdView(user, adminSelection);
          return;
        }
        void restoreSignedInUser(
          user,
          captureLegacySessionCandidate(),
          prefetchedResolution,
          { membershipSource, startupDevice: firstDevice }
        );
      },
    });

    // 저장된 가구명은 재방문 여부만 알려 줍니다. 구독과 실패한 모듈의 재요청은 세션 확인 뒤에 합니다.
    if (returningHome) {
      void Promise.allSettled([
        import('@/lib/expenseService'),
        import('@/features/category-budget/application/categoryCatalog'),
        isClientStartupInProgress() && import('@/platform/read-model/firestoreServerReadModel'),
      ]);
    }

    return () => {
      resolutionGenerationRef.current += 1;
      clearClientSessionScope();
      endpointRegistration.cancel();
      recovery.dispose();
      stopObserving();
    };
  }, [
    activateRemoteSession,
    beginAuthAction,
    clearResolvedSession,
    endpointRegistration,
    restoreAdministratorHouseholdView,
    restoreSignedInUser,
    sessionEnabled,
  ]);

  const signIn = useCallback(async () => {
    const current = beginAuthAction();
    const candidate = captureLegacySessionCandidate();
    setLegacyCandidate(candidate ?? null);
    setSessionError(null);
    try {
      const {
        signInWithEmulatorTestSession,
        signInWithGoogleSession,
      } = await loadAuthService();
      if (!current()) return;
      const session = activeUserRef.current
        ? { user: activeUserRef.current, signedInUserResolution: undefined }
        : isFirebaseEmulatorTestLoginEnabled()
          ? await signInWithEmulatorTestSession()
          : await signInWithGoogleSession();
      if (!current()) return;
      const user = session?.user ?? null;
      if (!user) {
        setSessionError('Google 로그인을 완료하지 못했습니다.');
        setSessionState('signed-out');
        return;
      }
      activeUserRef.current = user;
      const adminSelection = readAdminHouseholdViewSelection();
      if (adminSelection !== null && !isAndroidHostAvailable()) {
        await restoreAdministratorHouseholdView(user, adminSelection);
      } else {
        await restoreSignedInUser(user, candidate, session?.signedInUserResolution);
      }
    } catch (error) {
      if (!current()) return;
      setSessionError(errorMessage(error));
      setSessionState('signed-out');
    }
  }, [beginAuthAction, restoreAdministratorHouseholdView, restoreSignedInUser]);

  const recoverRemoteSession = useCallback(async () => {
    const scope = getClientSessionScope();
    if (!scope || scope.accessMode === 'administrator-readonly' || isClientSessionWriteBlocked(scope)) return;
    const generation = resolutionGenerationRef.current;
    const current = () =>
      resolutionGenerationRef.current === generation
      && getClientSessionScope() === scope && !isClientSessionWriteBlocked(scope);
    setRemoteSessionStatus('connecting');
    try {
      const {
        getCurrentUser,
        refreshAndroidWebAuth,
        restoreAndroidHostAuth,
      } = await loadAuthService();
      if (!current()) return;
      const currentUser = getCurrentUser();
      if (currentUser && currentUser.uid !== scope.principalUid) throw new Error('ANDROID_AUTH_RESTORE_REQUIRED');
      const session = currentUser
        ? await refreshAndroidWebAuth(currentUser)
        : await restoreAndroidHostAuth();
      if (!current()) return;
      if (session?.user.uid !== scope.principalUid) throw new Error('ANDROID_AUTH_RESTORE_REQUIRED');
      const user = session.user;
      activeUserRef.current = user;
      if (!session.signedInUserResolution) {
        activateRemoteSession();
        return;
      }
      await restoreSignedInUser(
        user,
        captureLegacySessionCandidate(),
        session.signedInUserResolution,
        { preserveResolvedSession: true, membershipSource: 'authoritative-prefetch' }
      );
    } catch (error) {
      if (!current()) return;
      setRemoteSessionStatus('degraded');
      setSessionError('로그인 정보를 확인하지 못했습니다. 다시 시도해 주세요.');
      throw error;
    }
  }, [activateRemoteSession, restoreSignedInUser]);

  const retrySession = useCallback(async () => {
    const user = activeUserRef.current;
    if (!user) {
      await signIn();
      return;
    }
    const adminSelection = readAdminHouseholdViewSelection();
    if (adminSelection !== null && !isAndroidHostAvailable()) {
      await restoreAdministratorHouseholdView(user, adminSelection);
      return;
    }
    await restoreSignedInUser(user, legacyCandidate ?? captureLegacySessionCandidate(), undefined, {
      preserveResolvedSession: true,
    });
  }, [legacyCandidate, restoreAdministratorHouseholdView, restoreSignedInUser, signIn]);

  const confirmLegacyMembership = useCallback(async () => {
    const user = activeUserRef.current;
    if (!user || !legacyCandidate) throw new Error('연결할 기존 세션 후보가 없습니다.');
    const current = beginAuthAction();
    setSessionState('resolving');
    setSessionError(null);
    try {
      const { householdCommands } = await import(
        '@/features/access-household/application/householdCommands'
      );
      if (!current()) return;
      await householdCommands.claimLegacyMembership(legacyCandidate);
      if (!current()) return;
      await restoreSignedInUser(user);
    } catch (error) {
      if (!current()) return;
      setSessionError(errorMessage(error));
      if (typeof error === 'object' && error !== null && 'code' in error
        && (error.code === 'LEGACY_MEMBERSHIP_NOT_FOUND' || error.code === 'LEGACY_CLAIM_DISABLED')) {
        clearLegacySessionCandidate();
        setLegacyCandidate(null);
        setSessionState('first-visit');
      } else {
        setSessionState('legacy-confirmation');
      }
      throw error;
    }
  }, [beginAuthAction, legacyCandidate, restoreSignedInUser]);

  const enterHousehold = useCallback(async (
    target: { householdName: string } | { invitationCode: string; signal: AbortSignal; onPending: () => void },
    memberName: string
  ) => {
    const user = activeUserRef.current;
    if (!user) throw new Error('Google 로그인이 필요합니다.');
    const current = beginAuthAction();
    setSessionError(null);
    try {
      if ('householdName' in target) setSessionState('resolving');
      const { householdCommands } = await import(
        '@/features/access-household/application/householdCommands'
      );
      if (!current()) return;
      if ('householdName' in target) {
        const created = await householdCommands.createWithSelf(target.householdName.trim(), memberName.trim());
        if (!current()) return;
        if (created.initializationStatus === 'failed' || created.initializationStatus === 'pending') {
          clearSignedInMembershipCache();
          setSessionError(INITIALIZATION_FAILED_MESSAGE);
          setSessionState('error');
          return;
        }
      } else {
        const code = target.invitationCode.trim().toUpperCase();
        const { waitForInvitation } = await import('@/platform/privacy/deviceInvitation');
        const connect = await waitForInvitation(code, memberName.trim(), target.signal, current, target.onPending);
        if (!current() || target.signal.aborted) return;
        setSessionState('resolving');
        const joined = await householdCommands.joinAsSelf(code, memberName.trim()).catch(async error => {
          if (!current()) throw error;
          if (error?.code === 'INVITATION_EXPIRED_OR_USED') {
            throw new Error('이미 사용했거나 만료된 초대 코드입니다. 새 코드를 요청해 주세요.');
          }
          // 가입 저장 직후 응답만 끊어진 경우에는 새 가입을 시도하지 않고 본인 회원 정보를 확인합니다.
          if (!connect) throw error;
          const result = await householdCommands.resolveSignedInUser();
          if (result.kind !== 'membership-found') throw error;
          return result.membership;
        });
        if (!current()) return;
        if (connect) {
          await restoreSignedInUser(user, undefined, undefined, {
            joiningDevice: { householdId: joined.householdId, memberId: joined.memberId, code },
          });
          return;
        }
      }
      await restoreSignedInUser(user);
    } catch (error) {
      if (!current()) return;
      setSessionError(errorMessage(error));
      setSessionState('first-visit');
      throw error;
    }
  }, [beginAuthAction, restoreSignedInUser]);

  const createHouseholdForSelf = useCallback(
    (householdName: string, memberName: string) => enterHousehold({ householdName }, memberName),
    [enterHousehold]
  );

  const joinHouseholdAsSelf = useCallback(
    (invitationCode: string, memberName: string, signal: AbortSignal, onPending: () => void) =>
      enterHousehold({ invitationCode, signal, onPending }, memberName),
    [enterHousehold]
  );

  const logout = useCallback(async () => {
    const current = beginAuthAction();
    let logoutError: unknown;
    if (Platform.isIOSPWA()) {
      try {
        const { removePwaFidEndpointForLogout } = await import(
          '@/platform/pwa/fidEndpointLifecycle'
        );
        if (!current()) return;
        await removePwaFidEndpointForLogout();
      } catch (error) {
        if (!current()) return;
        setSessionError('알림 연결 해제에 실패했습니다. 다시 로그아웃해 주세요.');
        throw error;
      }
    }
    if (!current()) return;
    try {
      const { logOut } = await loadAuthService();
      if (!current()) return;
      await logOut();
    } catch (error) {
      logoutError ??= error;
    }
    // SDK가 로그아웃을 먼저 통지할 수 있습니다. 다른 로그인으로 넘어간 경우만 중단합니다.
    if (!current() && activeUserRef.current) return;
    resolutionGenerationRef.current += 1;
    activeUserRef.current = null;
    clearResolvedSession();
    void clearDeviceLedgerCache();
    clearLegacySessionCandidate();
    clearAdminHouseholdViewSelection();
    clearSignedInMembershipCache();
    setLegacyCandidate(null);
    setSessionError(null);
    setSessionState('signed-out');
    try {
      await clearPwaRuntimeCaches();
      if (Platform.isIOSPWA() && logoutError === undefined) {
        const { completePwaSessionCleanup } = await import('@/platform/pwa/fidEndpointLifecycle');
        completePwaSessionCleanup();
      }
    } catch (error) {
      logoutError ??= error;
    }
    if (logoutError) throw logoutError;
  }, [beginAuthAction, clearResolvedSession]);

  return (
    <HouseholdContext.Provider value={{
      household,
      householdKey,
      isLoading: sessionState === 'resolving',
      isAuthenticated: sessionState === 'ready',
      isSessionVerified,
      remoteSessionStatus,
      remoteReadEpoch,
      currentMember,
      sessionState,
      sessionError,
      legacyCandidate,
      adminHouseholdView,
      signIn,
      retrySession,
      recoverRemoteSession,
      confirmLegacyMembership,
      createHouseholdForSelf,
      joinHouseholdAsSelf,
      logout,
      renameMember,
    }}>
      {children}
    </HouseholdContext.Provider>
  );
}

export function useHousehold() {
  const context = useContext(HouseholdContext);
  if (!context) throw new Error('useHousehold must be used within a HouseholdProvider');
  return context;
}
