/** @jest-environment node */
import {
  clearClientSessionScope, requireClientSessionScope, setClientSessionScope, setClientSessionWriteBlocked,
} from '@/composition/clientSessionScope';
import { deviceBindings } from '@/platform/privacy/deviceBinding';
import { requestPrivateFields } from '@/platform/read-model/privateFieldRequests';
import { forgetRecovery, getRecoverySession, registerRecovery, verifyRecovery } from '@/platform/privacy/recoverySession';
import { recoveryEnabled } from '@/platform/privacy/recoveryMarker';

const mockCall = jest.fn();
const mockRead = jest.fn();
const mockSave = jest.fn();
const mockOpen = jest.fn();
const mockChallenge = jest.fn();
const mockQuery = jest.fn();
const mockRemove = jest.fn();
jest.mock('firebase/functions', () => ({ httpsCallable: () => mockCall }));
jest.mock('@/platform/firebase/firebasePublicConfig', () => ({ firebaseConfig: { projectId: 'demo' } }));
jest.mock('@/platform/functions-api/fidSafeFirebaseFunctions', () => ({ getFidSafeFirebaseFunctions: () => ({}) }));
jest.mock('@/composition/webQueryRuntime', () => ({ getHouseholdQueryClient: () => ({ execute: mockQuery }) }));
jest.mock('@/platform/performance/clientStartupDiagnostics', () => ({ isClientStartupInProgress: () => false }));
jest.mock('@/platform/read-model/firestoreReadModel', () => ({ readRecoveryChallenge: (...args: unknown[]) => mockChallenge(...args) }));
jest.mock('@/platform/privacy/householdRecovery', () => ({
  importRecoveryKey: async () => 'imported', openLocalFields: (...args: unknown[]) => mockOpen(...args),
  readRecoveryKey: () => mockRead(), saveRecoveryKey: (...args: unknown[]) => mockSave(...args),
  removeRecoveryKey: () => mockRemove(),
}));

const session = { sessionGeneration: 1, principalUid: 'user', householdId: 'home', memberId: 'member', accessMode: 'member' as const };
const expected = { action: 'authorize', householdId: 'home', memberId: 'member' };
const response = { data: { ...expected, principalUid: 'user' } };
const items = [{ path: 'households/home/assets/item', fields: { balance: 'ciphertext' } }];
const flags = new Map<string, string>();
beforeAll(() => {
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage: {
    getItem: (k: string) => flags.get(k), setItem: (k: string, v: string) => flags.set(k, v),
    removeItem: (k: string) => flags.delete(k),
  } } });
});
beforeEach(() => {
  flags.clear();
  jest.resetAllMocks();
  setClientSessionScope(session);
  mockCall.mockResolvedValue(response);
  mockChallenge.mockResolvedValue({ path: 'households/home/categoryCatalog/current', fields: { categories: 'stored' } });
  mockRead.mockResolvedValue('reloaded');
  mockOpen.mockResolvedValue({ items: [{ categories: [] }] });
  deviceBindings.set(requireClientSessionScope(), { key: {} as CryptoKey, publicKey: 'unused', keyId: 'unused' });
});
afterEach(clearClientSessionScope);
afterAll(() => { Reflect.deleteProperty(globalThis, 'window'); });

it('등록과 재확인 후 일반 조회도 매번 권한만 서버에 요청하고 기기에서 엽니다', async () => {
  const scope = getRecoverySession('home', 'member');
  const current = () => true;
  await registerRecovery(scope, 'envelope', 'secret', current);
  expect(mockOpen.mock.calls.map(args => args[0])).toEqual(['imported', 'reloaded']);
  expect(mockSave).toHaveBeenCalledTimes(1);
  expect(mockChallenge).toHaveBeenCalledTimes(2);
  expect(Array.from(flags.values())).toEqual(['1']);
  mockOpen.mockResolvedValue({ items: [{ balance: 123 }] });
  await expect(requestPrivateFields(scope, items, 44, current)).resolves.toEqual({ items: [{ balance: 123 }] });
  expect(mockOpen).toHaveBeenLastCalledWith('reloaded', 'home', items);
  expect(mockCall.mock.calls).toEqual([[expected], [expected], [expected]]);
  expect(mockQuery).not.toHaveBeenCalled();
  setClientSessionScope({ ...session, memberId: 'different' });
  expect(await recoveryEnabled(requireClientSessionScope())).toBe(false);
  setClientSessionScope({ ...session, sessionGeneration: 2 });
  const next = requireClientSessionScope();
  expect(await recoveryEnabled(next)).toBe(true);
  await forgetRecovery(next);
  expect(mockRemove).toHaveBeenCalledTimes(1);
  expect(await recoveryEnabled(next)).toBe(false);
});

it('등록한 기기에서 거부, 권한 회수, 복호화 실패 시 서버 키로 우회하지 않습니다', async () => {
  const scope = requireClientSessionScope();
  await verifyRecovery(scope);
  for (const bad of [undefined, { data: { ...expected, principalUid: 'another' } }, { data: { ...response.data, memberId: 'other' } }]) {
    mockCall.mockResolvedValueOnce(bad ?? {});
    await expect(requestPrivateFields(scope, items, 44, () => true)).rejects.toThrow('DEVICE_ACCESS_DENIED');
  }
  mockOpen.mockRejectedValueOnce(new Error('corrupt'));
  await expect(requestPrivateFields(scope, items, 44, () => true)).rejects.toThrow('corrupt');
  mockCall.mockImplementationOnce(() => { setClientSessionWriteBlocked(scope, true); return response; });
  await expect(requestPrivateFields(scope, items, 44, () => true)).rejects.toThrow('DEVICE_SESSION_CHANGED');
  expect(mockQuery).not.toHaveBeenCalled();
});

it('잘못된 복구 자료나 저장 실패로 등록되지 않고 관리자와 이전 세션은 차단됩니다', async () => {
  const scope = requireClientSessionScope();
  const register = () => registerRecovery(scope, 'envelope', 'secret', () => true);
  mockOpen.mockResolvedValueOnce({ items: [{ categories: null }] });
  await expect(register()).rejects.toThrow('RECOVERY_CHALLENGE_INVALID');
  expect(mockSave).not.toHaveBeenCalled();
  mockSave.mockRejectedValueOnce(new Error('quota'));
  await expect(register()).rejects.toThrow('quota');
  expect(await recoveryEnabled(scope)).toBe(false);
  setClientSessionScope({ ...session, accessMode: 'administrator-readonly' });
  expect(() => getRecoverySession('home', 'member')).toThrow();
  await expect(verifyRecovery(scope)).rejects.toThrow();
});
