'use client';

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
  readSignedInMembershipCache,
  writeSignedInMembershipCache,
} from '@/features/access-household/application/signedInMembershipCache';
import type { SignedInUserResolution } from '@/features/access-household/application/signedInUserResolution';
import {
  cancelQueuedAuthoritativeMembershipResolution,
  MEMBERSHIP_RESOLUTION_REQUESTED_EVENT,
  requestAuthoritativeMembershipResolution,
} from '@/features/access-household/application/membershipResolutionRecovery';
import {
  markWebAuthCompleted,
  markWebAuthStarted,
  markWebBootstrapStarted,
  markWebHouseholdCompleted,
  markWebHouseholdStarted,
  markWebMembershipCacheUsed,
  markWebMembershipCompleted,
  markWebMembershipPrefetched,
  markWebMembershipStarted,
  scheduleAfterWebFirstLedgerPaint,
} from '@/platform/performance/webStartupPerformance';
import { REMOTE_SESSION_RECOVERED_EVENT } from '@/platform/functions-api/firebaseCallableRecovery';
import { isFirebaseEmulatorTestLoginEnabled } from '@/platform/firebase/firebaseEmulatorConfig';

import { householdFromResolution, householdToResolutionView, sameHousehold } from '@/features/access-household/application/householdReadModel';
import {
  HOUSEHOLD_READ_TIMEOUT_MS,
  INITIALIZATION_FAILED_MESSAGE,
  loadInitializedHousehold,
  requiresInitialization,
  SESSION_RESOLUTION_TIMEOUT_MS,
} from '@/features/access-household/application/householdInitialization';

const INTERACTIVE_AUTH_BOOTSTRAP_TIMEOUT_MS = 180_000;
const PWA_ENDPOINT_REGISTRATION_FALLBACK_MS = 15_000;
const MEMBERSHIP_RECOVERY_RETRY_BASE_MS = 2_000;
const MEMBERSHIP_RECOVERY_RETRY_MAX_MS = 30_000;

type AuthServiceModule = typeof import('@/lib/authService');

let authServiceModulePromise: Promise<AuthServiceModule> | undefined;

function loadAuthService(): Promise<AuthServiceModule> {
  if (authServiceModulePromise === undefined) {
    const loading = import('@/lib/authService').catch((error) => {
      authServiceModulePromise = undefined;
      throw error;
    });
    authServiceModulePromise = loading;
  }
  return authServiceModulePromise;
}

markWebBootstrapStarted();

export type HouseholdSessionState =
  | 'resolving'
  | 'signed-out'
  | 'legacy-confirmation'
  | 'first-visit'
  | 'ready'
  | 'error';

export type RemoteSessionStatus = 'connecting' | 'ready' | 'degraded';
type RestoreSignedInUserOutcome = 'preserved-transient-failure' | undefined;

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
  joinHouseholdAsSelf: (invitationCode: string, memberName: string) => Promise<void>;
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

export function HouseholdProvider({ children }: { children: ReactNode }) {
  const [household, setHousehold] = useState<Household | null>(null);
  const [householdKey, setHouseholdKey] = useState<string | null>(null);
  const [currentMember, setCurrentMember] = useState<HouseholdMember | null>(null);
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
  const householdRef = useRef<Household | null>(null);
  const currentMemberRef = useRef<HouseholdMember | null>(null);
  const resolutionGenerationRef = useRef(0);
  const sessionGenerationRef = useRef(0);
  const endpointRegistrationGenerationRef = useRef(0);
  const cancelEndpointRegistrationRef = useRef<(() => void) | undefined>();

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
    cancelEndpointRegistrationRef.current?.();
    cancelEndpointRegistrationRef.current = undefined;
    resetClientOptimisticProjections();
    clearClientSessionScope();
    householdRef.current = null;
    currentMemberRef.current = null;
    setHousehold(null);
    setHouseholdKey(null);
    setCurrentMember(null);
    setAdminHouseholdView(null);
    setIsSessionVerified(false);
    setRemoteSessionStatus('connecting');
  }, []);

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
      householdRef.current = loadedHousehold;
      currentMemberRef.current = null;
      setHousehold(loadedHousehold);
      setHouseholdKey(selection.householdId);
      setCurrentMember(null);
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
  }, [activateRemoteSession, clearResolvedSession]);

  const restoreSignedInUser = useCallback(async (
    user: User,
    candidate?: LegacySessionCandidate,
    prefetchedResolution?: SignedInUserResolution,
    options: {
      preserveResolvedSession?: boolean;
      membershipSource?: 'last-verified-cache' | 'authoritative-prefetch';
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
      const { sessionGeneration } = scope;

      const applyHousehold = (
        loadedHousehold: Household,
        persist = true,
        forcePersist = false
      ) => {
        if (!current()) return;
        const readModelSelf = loadedHousehold.members.find(
          (member) => member.id === resolvedSelf.id
        );
        const currentSelf =
          currentMemberRef.current?.id === resolvedSelf.id
            ? currentMemberRef.current
            : undefined;
        const self = [resolvedSelf, readModelSelf, currentSelf]
          .filter((member): member is HouseholdMember => member !== undefined)
          .reduce((latest, member) =>
            member.aggregateVersion >= latest.aggregateVersion ? member : latest
          );
        const currentHousehold =
          householdRef.current?.id === loadedHousehold.id
            ? householdRef.current
            : null;
        const currentMembersById = new Map(
          currentHousehold?.members.map((member) => [member.id, member]) ?? []
        );
        const members = loadedHousehold.members.map((member) => {
          const current = currentMembersById.get(member.id);
          if (member.id === self.id) return self;
          return current && current.aggregateVersion > member.aggregateVersion
            ? current
            : member;
        });
        if (!members.some((member) => member.id === self.id)) {
          members.push(self);
        }
        const nextHousehold = { ...loadedHousehold, members };
        const householdChanged = !sameHousehold(householdRef.current, nextHousehold);
        if (householdChanged) {
          householdRef.current = nextHousehold;
          setHousehold(nextHousehold);
        }
        setHouseholdKey(membership.householdId);
        currentMemberRef.current = self;
        setCurrentMember((current) =>
          current?.id === self.id
          && current.name === self.name
          && current.aggregateVersion === self.aggregateVersion
            ? current
            : self
        );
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
        if (
          Platform.isIOSPWA()
          && endpointRegistrationGenerationRef.current !== sessionGeneration
        ) {
          endpointRegistrationGenerationRef.current = sessionGeneration;
          cancelEndpointRegistrationRef.current?.();
          cancelEndpointRegistrationRef.current = scheduleAfterWebFirstLedgerPaint(
            () => {
              if (getClientSessionScope() !== scope) return;
              cancelEndpointRegistrationRef.current = undefined;
              void import('@/platform/pwa/fidEndpointLifecycle')
                .then(({ activatePwaFidEndpoint }) => {
                  if (getClientSessionScope() !== scope) return;
                  if (isClientSessionWriteBlocked(scope)) {
                    endpointRegistrationGenerationRef.current = 0;
                    return;
                  }
                  return activatePwaFidEndpoint();
                })
                .catch(() => {
                  // 알림 endpoint 등록 실패는 로그인과 가계부 사용을 막지 않습니다.
                  // 설정 화면에서 실제 서버 등록 상태와 재연결 동작을 제공합니다.
                });
            },
            {
              fallbackMs: PWA_ENDPOINT_REGISTRATION_FALLBACK_MS,
              idleTimeoutMs: 5_000,
            }
          );
        }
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
      const persist = !restoredFromCache && resolvedHousehold !== undefined;
      applyHousehold(
        preservedScope === scope && !resolvedHousehold && householdRef.current
          ? householdRef.current : initialHousehold,
        persist,
        persist
      );

      const needsBackgroundHouseholdRefresh = restoredFromCache || resolvedHousehold === undefined;
      if (!needsBackgroundHouseholdRefresh) return;

      // 저장된 scope로 원장 읽기를 즉시 시작하고, 표시용 가구 메타데이터만 병렬 갱신합니다.
      markWebHouseholdStarted();
      void loadInitializedHousehold(scope, isCurrentAttempt)
        .then((initialized) => {
          if (!initialized || !current()) return;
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
  }, [activateRemoteSession, clearResolvedSession]);

  useEffect(() => {
    let disposed = false;
    let unsubscribeAuth: (() => void) | undefined;
    let androidBootstrapPending = isAndroidHostAvailable();
    let androidBootstrapStarted = false;
    let observedAndroidUser: User | undefined;
    let membershipResolutionInFlight: number | undefined;
    let membershipResolutionRetryId: number | undefined;
    let membershipResolutionRetryAttempt = 0;
    let membershipResolutionRetryUid: string | null = null;
    let authObserverStartRequested = false;

    const cancelMembershipResolutionRetry = () => {
      if (membershipResolutionRetryId !== undefined) {
        window.clearTimeout(membershipResolutionRetryId);
        membershipResolutionRetryId = undefined;
      }
      membershipResolutionRetryAttempt = 0;
      membershipResolutionRetryUid = null;
    };

    const applyUser = (
      user: User | null,
      prefetchedResolution?: SignedInUserResolution,
      membershipSource?: 'last-verified-cache' | 'authoritative-prefetch',
    ) => {
      if (disposed) return;
      cancelMembershipResolutionRetry();
      cancelQueuedAuthoritativeMembershipResolution();
      if (!user || !prefetchedResolution) clearSignedInMembershipCache();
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
        { membershipSource }
      );
    };

    const scheduleMembershipResolutionRetry = (principalUid: string) => {
      if (
        disposed
        || activeUserRef.current?.uid !== principalUid
        || membershipResolutionRetryId !== undefined
      ) {
        return;
      }
      membershipResolutionRetryUid = principalUid;
      const delay = Math.min(
        MEMBERSHIP_RECOVERY_RETRY_MAX_MS,
        MEMBERSHIP_RECOVERY_RETRY_BASE_MS
          * (2 ** Math.min(membershipResolutionRetryAttempt, 4))
      );
      membershipResolutionRetryAttempt += 1;
      const generation = resolutionGenerationRef.current;
      const scope = getClientSessionScope();
      membershipResolutionRetryId = window.setTimeout(() => {
        membershipResolutionRetryId = undefined;
        if (
          disposed
          || resolutionGenerationRef.current !== generation
          || getClientSessionScope() !== scope
          || membershipResolutionRetryUid !== principalUid
          || activeUserRef.current?.uid !== principalUid
        ) {
          return;
        }
        handleMembershipResolutionRequest();
      }, delay);
    };

    const handleMembershipResolutionRequest = () => {
      const user = activeUserRef.current;
      if (
        disposed
        || !user
        || membershipResolutionInFlight === resolutionGenerationRef.current
      ) {
        return;
      }
      if (readAdminHouseholdViewSelection() !== null && !isAndroidHostAvailable()) return;

      if (membershipResolutionRetryUid === user.uid) {
        if (membershipResolutionRetryId !== undefined) {
          window.clearTimeout(membershipResolutionRetryId);
          membershipResolutionRetryId = undefined;
        }
      } else {
        membershipResolutionRetryAttempt = 0;
      }
      membershipResolutionRetryUid = user.uid;
      cancelQueuedAuthoritativeMembershipResolution();
      clearSignedInMembershipCache();
      const restoration = restoreSignedInUser(
        user,
        captureLegacySessionCandidate(),
        undefined,
        { preserveResolvedSession: true }
      );
      const generation = resolutionGenerationRef.current;
      membershipResolutionInFlight = generation;
      void restoration.then((outcome) => {
        if (disposed || resolutionGenerationRef.current !== generation) return;
        cancelQueuedAuthoritativeMembershipResolution();
        if (outcome === 'preserved-transient-failure') {
          scheduleMembershipResolutionRetry(user.uid);
          return;
        }
        cancelMembershipResolutionRetry();
      }).finally(() => {
        if (membershipResolutionInFlight === generation) membershipResolutionInFlight = undefined;
      });
    };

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
        clearResolvedSession();
        setSessionError(errorMessage(error));
        setSessionState('error');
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

    const startAuthObserver = () => {
      if (disposed || authObserverStartRequested) return;
      authObserverStartRequested = true;
      markWebAuthStarted();

      // 인증 모듈을 별도 청크로 불러오고 즉시 Auth observer와 Android
      // native custom-token 복구를 시작합니다.
      void loadAuthService().then(({ onAuthChange }) => {
        if (disposed) return;
        unsubscribeAuth = onAuthChange(handleAuthChange);
        setRemoteSessionStatus((current) =>
          current === 'degraded' ? 'connecting' : current
        );

        // 첫 observer 결과로 영속 Web Auth 여부를 확인한 뒤에만 Native fallback을 시작합니다.
      })
      .catch((error) => {
        if (disposed) return;
        markWebAuthCompleted(false);
        clearResolvedSession();
        setSessionError(errorMessage(error));
        setSessionState('error');
      });
    };
    startAuthObserver();
    window.addEventListener(
      MEMBERSHIP_RESOLUTION_REQUESTED_EVENT,
      handleMembershipResolutionRequest
    );

    return () => {
      disposed = true;
      resolutionGenerationRef.current += 1;
      clearClientSessionScope();
      cancelEndpointRegistrationRef.current?.();
      cancelEndpointRegistrationRef.current = undefined;
      cancelMembershipResolutionRetry();
      cancelQueuedAuthoritativeMembershipResolution();
      unsubscribeAuth?.();
      window.removeEventListener(
        MEMBERSHIP_RESOLUTION_REQUESTED_EVENT,
        handleMembershipResolutionRequest
      );
    };
  }, [
    activateRemoteSession,
    beginAuthAction,
    clearResolvedSession,
    restoreAdministratorHouseholdView,
    restoreSignedInUser,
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

  const createHouseholdForSelf = useCallback(async (
    householdName: string,
    memberName: string
  ) => {
    const user = activeUserRef.current;
    if (!user) throw new Error('Google 로그인이 필요합니다.');
    const current = beginAuthAction();
    setSessionState('resolving');
    setSessionError(null);
    try {
      const { householdCommands } = await import(
        '@/features/access-household/application/householdCommands'
      );
      if (!current()) return;
      const created = await householdCommands.createWithSelf(householdName.trim(), memberName.trim());
      if (!current()) return;
      if (created.initializationStatus === 'failed' || created.initializationStatus === 'pending') {
        clearSignedInMembershipCache();
        setSessionError(INITIALIZATION_FAILED_MESSAGE);
        setSessionState('error');
        return;
      }
      await restoreSignedInUser(user);
    } catch (error) {
      if (!current()) return;
      setSessionError(errorMessage(error));
      setSessionState('first-visit');
      throw error;
    }
  }, [beginAuthAction, restoreSignedInUser]);

  const joinHouseholdAsSelf = useCallback(async (
    invitationCode: string,
    memberName: string
  ) => {
    const user = activeUserRef.current;
    if (!user) throw new Error('Google 로그인이 필요합니다.');
    const current = beginAuthAction();
    setSessionState('resolving');
    setSessionError(null);
    try {
      const { householdCommands } = await import(
        '@/features/access-household/application/householdCommands'
      );
      if (!current()) return;
      await householdCommands.joinAsSelf(invitationCode.trim(), memberName.trim());
      if (!current()) return;
      await restoreSignedInUser(user);
    } catch (error) {
      if (!current()) return;
      setSessionError(errorMessage(error));
      setSessionState('first-visit');
      throw error;
    }
  }, [beginAuthAction, restoreSignedInUser]);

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

  const renameMember = useCallback(async (memberId: string, name: string) => {
    const trimmedName = name.trim();
    if (!household || !currentMember || memberId !== currentMember.id) {
      throw new Error('본인의 이름만 변경할 수 있습니다.');
    }
    if (!trimmedName) throw new Error('이름을 입력해 주세요.');
    if (trimmedName === currentMember.name) return;

    const scope = getClientSessionScope();
    const { renameHouseholdMember } = await import('@/lib/householdService');
    if (!scope || getClientSessionScope() !== scope) return;
    await renameHouseholdMember(
      household.id,
      trimmedName,
      currentMember.aggregateVersion
    );
    // 이 작업을 시작한 세션만 갱신합니다. 응답 대기 중 받은 가구 metadata와
    // 다른 멤버의 변경을 예전 render의 household로 되돌리지 않습니다.
    if (getClientSessionScope() !== scope) return;
    const latestHousehold = householdRef.current;
    const latestMember = currentMemberRef.current;
    if (latestHousehold?.id !== household.id || latestMember?.id !== currentMember.id) return;
    const updated = latestMember.aggregateVersion > currentMember.aggregateVersion + 1 ? latestMember : {
      ...currentMember,
      name: trimmedName,
      aggregateVersion: currentMember.aggregateVersion + 1,
    };
    currentMemberRef.current = updated;
    setCurrentMember(updated);
    const updatedHousehold = {
      ...latestHousehold,
      members: latestHousehold.members.map((member) => member.id === updated.id ? updated : member),
    };
    householdRef.current = updatedHousehold;
    setHousehold(updatedHousehold);

    const principalUid = activeUserRef.current?.uid;
    const cachedResolution = principalUid
      ? readSignedInMembershipCache(principalUid)
      : undefined;
    if (
      principalUid
      && cachedResolution?.kind === 'membership-found'
      && cachedResolution.membership.householdId === household.id
      && cachedResolution.membership.memberId === updated.id
    ) {
      writeSignedInMembershipCache(principalUid, {
        ...cachedResolution,
        membership: {
          ...cachedResolution.membership,
          displayName: updated.name,
          aggregateVersion: updated.aggregateVersion,
        },
        household: householdToResolutionView(updatedHousehold),
      });
    }
  }, [currentMember, household]);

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
