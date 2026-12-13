import { httpsCallable } from 'firebase/functions';
import { clearClientSessionScope, getClientSessionScope, setClientSessionScope, setClientSessionWriteBlocked } from '@/composition/clientSessionScope';
import { getHouseholdCommandClient } from '@/composition/webCommandRuntime';
import { getHouseholdQueryClient } from '@/composition/webQueryRuntime';
import { HOUSEHOLD_COMMAND_RESPONSE_CONTRACT_VERSION } from '@/platform/functions-api/householdCommandContract';
import { HOUSEHOLD_QUERY_RESPONSE_CONTRACT_VERSION } from '@/platform/functions-api/householdQueryContract';
import { REMOTE_SESSION_RECOVERED_EVENT } from '@/platform/functions-api/firebaseCallableRecovery';

const mockAuth = { currentUser: { uid: 'owner', getIdToken: jest.fn(async () => 'fixture') } };
jest.mock('firebase/auth', () => ({
  initializeAuth: () => mockAuth, getAuth: () => mockAuth, GoogleAuthProvider: jest.fn(), browserLocalPersistence: { type: 'LOCAL' },
}));
jest.mock('@/lib/firebaseApp', () => ({ app: { name: 'local-test' } }));
jest.mock('firebase/functions', () => ({ getFunctions: () => ({}), httpsCallable: jest.fn() }));

const member = { principalUid: 'owner', memberId: 'member', householdId: 'home', sessionGeneration: 1 };
const send = jest.fn();
beforeEach(() => {
  Object.assign(window, { HouseholdNativeBridge: { postMessage: jest.fn() } });
  setClientSessionScope(member);
  send.mockReset().mockRejectedValueOnce({ code: 'functions/unauthenticated' });
  (httpsCallable as jest.Mock).mockReturnValue(send);
});
afterEach(() => {
  clearClientSessionScope();
  Reflect.deleteProperty(window, 'HouseholdNativeBridge');
});

const edit = () => getHouseholdCommandClient().execute('category.update.v1', {
  categoryId: 'food', changes: { label: '외식' }, expectedVersion: 2,
});
const read = () => getHouseholdQueryClient().execute('access.list-asset-owner-profiles.v1', {});

describe.each([['편집', edit], ['조회', read]] as const)('%s 인증 복구', (kind, request) => {
  it('같은 세션에서만 최초 전송 키로 한 번 재시도한다', async () => {
    send.mockImplementationOnce(async ({ commandId, queryId }) => ({ data: {
      contractVersion: kind === '편집' ? HOUSEHOLD_COMMAND_RESPONSE_CONTRACT_VERSION : HOUSEHOLD_QUERY_RESPONSE_CONTRACT_VERSION,
      commandId, queryId, result: { kind: 'succeeded', value: kind === '편집' ? { catalogVersion: 6 } : { profiles: [] } },
    } }));
    await request();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0]).toEqual(send.mock.calls[0][0]);
    expect(send.mock.calls[0][0].householdId).toBe('home');
  });

  it.each([
    { principalUid: 'second', memberId: 'second' }, { householdId: 'other' },
    { accessMode: 'administrator-readonly' as const }, { sessionGeneration: 2 },
  ])('세션 전환 뒤에는 원래 요청을 다시 보내지 않는다 %j', async change => {
    const pending = request();
    setClientSessionScope({ ...member, ...change });
    await expect(pending).rejects.toThrow('SESSION_CHANGED');
    expect(send).toHaveBeenCalledTimes(1);
  });
});

it('인증 갱신 직후 쓰기 자격 확인이 시작되면 기존 요청도 재전송하지 않는다', async () => {
  const block = () => setClientSessionWriteBlocked(getClientSessionScope()!, true);
  window.addEventListener(REMOTE_SESSION_RECOVERED_EVENT, block, { once: true });
  try {
    await expect(edit()).rejects.toMatchObject({ code: 'SESSION_NOT_VERIFIED' });
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    window.removeEventListener(REMOTE_SESSION_RECOVERED_EVENT, block);
  }
});
