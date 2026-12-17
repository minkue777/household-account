import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { onIdTokenChanged, signInWithCustomToken, signInWithPopup, signOut, type User } from 'firebase/auth';
import { HouseholdProvider, useHousehold } from '@/contexts/HouseholdContext';
import { clearClientSessionScope, getClientSessionScope, setClientSessionScope } from '@/composition/clientSessionScope';
import { householdCommands } from '@/features/access-household/application/householdCommands';
import { readSignedInMembershipCache, writeSignedInMembershipCache } from '@/features/access-household/application/signedInMembershipCache';
import { HOUSEHOLD_COMMAND_RESPONSE_CONTRACT_VERSION } from '@/platform/functions-api/householdCommandContract';
import { getMemberProtectionHint } from '@/platform/read-model/protectedHome';

jest.mock('firebase/auth', () => ({
  initializeAuth: () => ({}), GoogleAuthProvider: jest.fn(),
  signInWithCustomToken: jest.fn(), signInWithPopup: jest.fn(), onIdTokenChanged: jest.fn(), signOut: jest.fn(async () => {}),
}));
jest.mock('@/lib/firebaseApp', () => ({ app: { name: 'session-test' } }));
jest.mock('@/platform/read-model/firestoreReadModel', () => ({
  db: {}, collection: () => ({}), doc: (_: unknown, id: string) => id,
  getDocFromServer: (id: string) => mockRead(id),
  timestampToDate: (value: string) => new Date(value),
}));
jest.mock('firebase/functions', () => ({ getFunctions: () => ({}), httpsCallable: () => mockSend }));

const uid = 'user-1';
const member = { id: 'member-1', name: '첫째', aggregateVersion: 1 };
const household = {
  id: 'house-1', name: '첫 가구', createdAt: '2026-11-01T00:00:00.000Z', members: [member],
  homeSummaryConfig: { leftCard: 'monthlySpent', rightCard: 'yearlySpent' }, defaultCategoryKey: 'food',
  initializationStatus: 'completed' as const, selectedLocalCurrencyType: 'gyeonggi',
  categoryCatalogVersion: 7, homeSummaryConfigVersion: 8,
};
const unprotectedHousehold = { ...household, protectedHome: false };
const found = {
  kind: 'membership-found' as const,
  membership: {
    householdId: household.id, memberId: member.id, displayName: member.name,
    aggregateVersion: 1, status: 'active' as const, capabilities: ['household.read', 'household.write'],
  },
  household,
};
const resolveCommand = 'access.resolve-signed-in-user.v1';
const retryCommand = 'access.retry-household-initialization.v1';
const mockSend = jest.fn();
const mockRead = jest.fn();
const mockRetry = jest.fn();
let observe: (user: User | null) => void;
let initialUser: User | null;
let resolution: unknown;

function snapshot(status: string, encrypted = false) {
  return {
    exists: () => true, id: household.id,
    data: () => ({ ...household, initializationStatus: status, ...(encrypted ? { encryptionVersion: 1 } : {}) }),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { resolve, promise };
}

function android(response: object) {
  initialUser = null;
  window.HouseholdNativeBridge = {
    onmessage: null,
    postMessage(raw) {
      const { operation, requestId } = JSON.parse(raw);
      expect(operation).toBe('auth.sign-in');
      this.onmessage?.({ data: JSON.stringify({
        contractVersion: 'android-bridge-response.v1', requestId,
        result: { kind: 'succeeded', value: { customToken: 'test', ...response } },
      }) });
    },
  };
}

function Probe() {
  const { sessionState, sessionError, household: current, retrySession, signIn, createHouseholdForSelf } = useHousehold();
  return <>
    <output data-testid="state">{sessionState}</output>
    <output data-testid="error">{sessionError}</output>
    <output data-testid="household">{JSON.stringify(current)}</output>
    <button onClick={() => void retrySession()}>다시 시도</button>
    <button onClick={() => void signIn()}>로그인</button>
    <button onClick={() => void createHouseholdForSelf('가구', '본인')}>가구 생성</button>
  </>;
}
function mount() { return render(<HouseholdProvider><Probe /></HouseholdProvider>); }
const state = () => screen.getByTestId('state').textContent;
const current = () => JSON.parse(screen.getByTestId('household').textContent!);
const sent = () => mockSend.mock.calls.map(([envelope]) => envelope.command);

beforeEach(() => {
  jest.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  initialUser = { uid } as User;
  resolution = found;
  jest.mocked(onIdTokenChanged).mockImplementation((_auth, callback) => {
    observe = callback as typeof observe;
    observe(initialUser);
    return jest.fn();
  });
  jest.mocked(signInWithCustomToken).mockResolvedValue({ user: { uid } } as never);
  mockRead.mockReset().mockResolvedValue(snapshot('completed'));
  mockRetry.mockReset().mockResolvedValue({ initializationStatus: 'completed' });
  mockSend.mockImplementation(async ({ command, commandId }) => {
    const value = command === retryCommand ? await mockRetry() : resolution;
    return { data: { contractVersion: HOUSEHOLD_COMMAND_RESPONSE_CONTRACT_VERSION, commandId,
      result: { kind: 'succeeded', value } } };
  });
});

afterEach(() => {
  delete window.HouseholdNativeBridge;
  clearClientSessionScope();
});

it.each(['web', 'cache', 'android'])('[HH-005] %s 로그인 결과와 캐시는 같은 버전·지역화폐·초기화 상태를 보존한다', async path => {
  if (path === 'android') android({ principalUid: uid, signedInUserResolution: found });
  if (path === 'cache') writeSignedInMembershipCache(uid, found);
  mount();
  await waitFor(() => expect(state()).toBe('ready'));
  const expected = path === 'cache' ? unprotectedHousehold : household;
  await waitFor(() => expect(current()).toEqual(expected));
  expect(readSignedInMembershipCache(uid)).toEqual({ ...found, household: expected });
  expect(sent()).toEqual(path === 'web' ? [resolveCommand] : []);
  expect(mockRead).toHaveBeenCalledTimes(path === 'cache' ? 1 : 0);
});

it.each(['web', 'android'])('[HH-007] %s 초기화 실패는 한 번 재시도한 뒤 서버 설정을 읽는다', async path => {
  resolution = { ...found, household: { ...household, initializationStatus: 'failed' } };
  if (path === 'android') android({ principalUid: uid, signedInUserResolution: resolution });
  mount();
  await waitFor(() => expect(state()).toBe('ready'));
  expect(sent()).toEqual(path === 'web' ? [resolveCommand, retryCommand] : [retryCommand]);
  expect(mockRead).toHaveBeenCalledTimes(1);
  expect(current()).toEqual(unprotectedHousehold);
  expect(readSignedInMembershipCache(uid)).toEqual({ ...found, household: unprotectedHousehold });
});

it.each(['web', 'android'])('[HH-003] %s 기존 계정 연결이 꺼져 있으면 저장된 후보를 확인 화면에 열지 않는다', async path => {
  localStorage.setItem('householdKey', 'old');
  localStorage.setItem('currentMemberId', 'old-id');
  resolution = { kind: 'first-visit-required', choices: ['create', 'join'], legacyClaimEnabled: false };
  if (path === 'android') android({ principalUid: uid, signedInUserResolution: resolution });
  mount();
  await waitFor(() => expect(state()).not.toBe('resolving'));
  expect(state()).toBe('first-visit');
  expect(localStorage.getItem('householdKey')).toBeNull();
  expect(getClientSessionScope()).toBeUndefined();
});

it('Android 구형 토큰만 있으면 별도 조회를 한 번 한다', async () => {
  android({});
  mount();
  await waitFor(() => expect(state()).toBe('ready'));
  expect(sent()).toEqual([resolveCommand]);
  expect(current()).toEqual(household);
});

it('Android UID가 다르면 캐시나 가구 세션을 열지 않는다', async () => {
  android({ principalUid: 'other', signedInUserResolution: found });
  mount();
  await waitFor(() => expect(state()).toBe('error'));
  expect(signOut).toHaveBeenCalledTimes(1);
  expect(getClientSessionScope()).toBeUndefined();
  expect(readSignedInMembershipCache(uid)).toBeUndefined();
});

async function restoreCache() {
  writeSignedInMembershipCache(uid, found);
  const read = deferred<ReturnType<typeof snapshot>>();
  mockRead.mockReturnValueOnce(read.promise);
  const { unmount } = mount();
  await waitFor(() => expect(mockRead).toHaveBeenCalledTimes(1));
  expect(state()).toBe('ready');
  return { ...read, unmount };
}

it.each([true, false])('[HH-005] 이전 캐시에 없던 보호 여부를 서버에서 확인하고 다음 복원에도 유지한다 (보호=%s)', async encrypted => {
  const first = await restoreCache();
  expect(current()).toEqual(household);
  expect(readSignedInMembershipCache(uid)).toEqual(found);
  await act(async () => first.resolve(snapshot('completed', encrypted)));
  const expected = { ...household, protectedHome: encrypted };
  expect(current()).toEqual(expected);
  expect(readSignedInMembershipCache(uid)).toEqual({ ...found, household: expected });
  first.unmount();

  // 다음 로그인은 새 가구 문서가 도착하기 전에도 저장된 보호 여부를 구분합니다.
  const refresh = deferred<ReturnType<typeof snapshot>>();
  mockRead.mockReturnValueOnce(refresh.promise);
  mount();
  await waitFor(() => expect(mockRead).toHaveBeenCalledTimes(2));
  expect(state()).toBe('ready');
  expect(current()).toEqual(expected);
  expect(sent()).toEqual([]);
  await act(async () => refresh.resolve(snapshot('completed', encrypted)));
  expect(readSignedInMembershipCache(uid)).toEqual({ ...found, household: expected });
});

it('[HH-005] 이전 평문 가구의 캐시를 복원해도 같은 세션에서 확인한 암호화 상태로 검색한다', async () => {
  writeSignedInMembershipCache(uid, { ...found, household: unprotectedHousehold });
  const refresh = deferred<ReturnType<typeof snapshot>>();
  mockRead.mockReturnValueOnce(refresh.promise);
  mount();
  await waitFor(() => expect(mockRead).toHaveBeenCalledTimes(1));
  const scope = getClientSessionScope()!;
  expect(getMemberProtectionHint(scope)).toBe(false);
  await act(async () => refresh.resolve(snapshot('completed', true)));
  expect(getClientSessionScope()).toBe(scope);
  expect(getMemberProtectionHint(scope)).toBe(true);
});

async function switchUser(householdId = 'house-2') {
  resolution = {
    ...found,
    membership: { ...found.membership, householdId, memberId: 'member-2' },
    household: { ...household, id: householdId, name: '새 가구' },
  };
  await act(async () => observe({ uid: 'user-2' } as User));
  expect(current().name).toBe('새 가구');
}

it.each([['completed', 'house-2'], ['pending', 'house-2'], ['failed', 'house-2'], ['failed', 'house-1']])(
  '[HH-005] 이전 사용자의 %s 응답이 새 사용자의 %s 화면과 캐시, 초기화 요청에 영향을 주지 않는다', async (status, next) => {
    const read = await restoreCache();
    await switchUser(next);
    const scope = getClientSessionScope();
    const cache = readSignedInMembershipCache('user-2');
    await act(async () => read.resolve(snapshot(status)));
    expect(sent()).toEqual([resolveCommand]);
    expect(state()).toBe('ready');
    expect(current().name).toBe('새 가구');
    expect(getClientSessionScope()).toBe(scope);
    expect(readSignedInMembershipCache('user-2')).toEqual(cache);
  }
);

it('같은 로그인 시도라도 가구 세션이 교체되면 이전 초기화 요청을 보내지 않는다', async () => {
  const read = await restoreCache();
  setClientSessionScope({ ...getClientSessionScope()!, sessionGeneration: 100 });
  await act(async () => read.resolve(snapshot('failed')));
  expect(sent()).toEqual([]);
  expect(state()).toBe('ready');
});

it('초기화 명령 대기 중 사용자가 바뀌면 이전 가구를 다시 읽지 않는다', async () => {
  const read = await restoreCache();
  const retry = deferred<{ initializationStatus: string }>();
  mockRetry.mockReturnValueOnce(retry.promise);
  await act(async () => read.resolve(snapshot('pending')));
  expect(sent()).toEqual([retryCommand]);
  await switchUser();
  await act(async () => retry.resolve({ initializationStatus: 'completed' }));
  expect(mockRead).toHaveBeenCalledTimes(1);
  expect(current().name).toBe('새 가구');
});

it('백그라운드 초기화 중 일시 오류는 검증된 화면을 보존하고 복구 전까지 편집을 막는다', async () => {
  const read = await restoreCache();
  mockRetry.mockRejectedValueOnce({ code: 'functions/unavailable' });
  await act(async () => read.resolve(snapshot('failed')));
  expect(sent()).toEqual([retryCommand]);
  expect(state()).toBe('ready');
  expect(current()).toEqual(household);
  expect(screen.getByTestId('error')).toHaveTextContent('다시 시도');
  await expect(householdCommands.renameSelf(household.id, '이름', 1)).rejects.toMatchObject({ code: 'SESSION_NOT_VERIFIED' });
  expect(sent()).toEqual([retryCommand]);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '다시 시도' })); });
  expect(state()).toBe('ready');
  await householdCommands.renameSelf(household.id, '이름', 1);
  expect(sent()).toEqual([retryCommand, resolveCommand, 'access.rename-self.v1']);
});

it('로그인 직후 같은 UID의 토큰 갱신은 가구 세션을 교체하거나 메타데이터를 추가로 읽지 않는다', async () => {
  mount();
  await waitFor(() => expect(state()).toBe('ready'));
  const scope = getClientSessionScope();
  await act(async () => observe({ uid } as User));
  expect(getClientSessionScope()).toBe(scope);
  expect(mockRead).not.toHaveBeenCalled();
  expect(sent()).toEqual([resolveCommand]);
  await act(async () => observe(null));
  await act(async () => observe({ uid } as User));
  expect(getClientSessionScope()).not.toBe(scope);
  expect(sent()).toEqual([resolveCommand, resolveCommand]);
});

it('다른 사용자의 로그인이 먼저 확정되면 늦게 끝난 로그인 팝업이 앞선 사용자를 되살리지 않는다', async () => {
  initialUser = null;
  const popup = deferred<Awaited<ReturnType<typeof signInWithPopup>>>();
  jest.mocked(signInWithPopup).mockReturnValueOnce(popup.promise);
  mount();
  await waitFor(() => expect(state()).toBe('signed-out'));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '로그인' })); });
  await switchUser();
  const scope = getClientSessionScope();
  await act(async () => popup.resolve({ user: { uid } } as never));
  expect(sent()).toEqual([resolveCommand]);
  expect(getClientSessionScope()).toBe(scope);
  expect(readSignedInMembershipCache(uid)).toBeUndefined();
});

it('이전 사용자의 생성 실패가 새 사용자의 가구나 cache를 지우지 않는다', async () => {
  resolution = { kind: 'first-visit-required', choices: ['create', 'join'] };
  mount();
  await waitFor(() => expect(state()).toBe('first-visit'));
  const created = deferred<object>();
  mockSend.mockImplementationOnce(async ({ commandId }) => ({
    data: { contractVersion: HOUSEHOLD_COMMAND_RESPONSE_CONTRACT_VERSION, commandId,
      result: { kind: 'succeeded', value: await created.promise } },
  }));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '가구 생성' })); });
  await switchUser();
  await act(async () => created.resolve({ householdId: household.id, memberId: member.id, initializationStatus: 'failed' }));
  expect(state()).toBe('ready');
  expect(readSignedInMembershipCache('user-2')?.household?.name).toBe('새 가구');
});
