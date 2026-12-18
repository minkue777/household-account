/** @jest-environment node */
import {
  clearClientSessionScope, requireClientSessionScope, setClientSessionScope, setClientSessionWriteBlocked,
} from '@/composition/clientSessionScope';
import { deviceBindings } from '@/platform/privacy/deviceBinding';
import { requestPrivateFields } from '@/platform/read-model/privateFieldRequests';
import {
  checkStoredConnection, forgetRecovery, getRecoverySession, prepareRecoveryInbox, probeRecoveryInbox, registerRecovery, verifyRecovery,
} from '@/platform/privacy/recoverySession';
import { markRecovery, recoveryEnabled } from '@/platform/privacy/recoveryMarker';
import { randomBytes } from 'node:crypto';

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
  removeRecoveryKey: () => mockRemove(), savedDuringCurrentPage: () => false,
}));

const session = { sessionGeneration: 1, principalUid: 'user', householdId: 'home', memberId: 'member', accessMode: 'member' as const };
const expected = { action: 'authorize', householdId: 'home', memberId: 'member' };
const response = { data: { ...expected, principalUid: 'user' } };
const items = [{ path: 'households/home/assets/item', fields: { balance: 'ciphertext' } }];
const flags = new Map<string, string>();
const { probeInbox, seal, sealInboxMessage } = jest.requireActual<{
  probeInbox(key: string, id: string): { messageId: string; packet: object };
  seal(key: string, id: string, messageId: string, text: string): { packet: object };
  sealInboxMessage(key: string, id: string, messageId: string, data: object): { packet: object };
}>('../../../../functions/src/adapters/firebase/privacy/deviceOnly');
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

it('저장 확인은 매번 서버의 암호문과 기기의 저장 정보를 다시 읽고 권한 확인만 요청한다', async () => {
  const scope = requireClientSessionScope();
  await expect(checkStoredConnection(scope)).resolves.toBe('verified');
  mockOpen.mockRejectedValueOnce(new Error('invalid'));
  await expect(checkStoredConnection(scope)).rejects.toThrow();
  expect(mockCall.mock.calls).toEqual([[expected], [expected]]);
  expect(mockRead).toHaveBeenCalledTimes(2);
  expect(mockChallenge.mock.calls).toEqual([['home'], ['home']]);
  expect(mockOpen).toHaveBeenCalledWith('reloaded', 'home', [
    { path: 'households/home/categoryCatalog/current', fields: { categories: 'stored' } },
  ]);
  expect(mockQuery).not.toHaveBeenCalled();
  expect(mockSave).not.toHaveBeenCalled();
  expect(mockRemove).not.toHaveBeenCalled();
  expect(flags.size).toBe(0);
});

it('권한이 바뀌면 검사 결과를 내거나 자동 연결하지 않는다', async () => {
  const scope = requireClientSessionScope();
  mockChallenge.mockImplementationOnce(() => { clearClientSessionScope(); });
  await expect(checkStoredConnection(scope)).rejects.toThrow('DEVICE_SESSION_CHANGED');
  expect(mockCall.mock.calls).toEqual([[expected]]);
  expect(mockOpen).not.toHaveBeenCalled();
  expect(mockQuery).not.toHaveBeenCalled();
  expect(mockSave).not.toHaveBeenCalled();
});

it('등록 여부를 읽을 수 없으면 저장소 오류를 감추고 서버 키 조회도 시작하지 않는다', async () => {
  const scope = requireClientSessionScope();
  const read = () => requestPrivateFields(scope, items, 44, () => true);
  const denied = jest.spyOn(window.localStorage, 'getItem').mockImplementation(() => { throw new Error('private detail'); });
  try {
    await expect(read()).rejects.toEqual(new Error('RECOVERY_STORAGE_UNAVAILABLE'));
    denied.mockReturnValue('broken');
    await expect(read()).rejects.toEqual(new Error('RECOVERY_STORAGE_UNAVAILABLE'));
  } finally {
    denied.mockRestore();
  }
  expect(mockQuery).not.toHaveBeenCalled();
  expect(mockCall).not.toHaveBeenCalled();
});

it('안내 문구만 기기에서 복호화하며 서버에는 공개키와 조회 범위만 보내고 설정을 유지한다', async () => {
  const scope = requireClientSessionScope();
  await markRecovery(scope, true);
  const original = new Map(flags);
  mockRead.mockResolvedValue(await crypto.subtle.importKey('raw', randomBytes(32), 'HKDF', false, ['deriveKey']));
  mockCall.mockImplementation(({ publicKey, householdId }) => ({
    data: { action: 'probe', ...probeInbox(publicKey, householdId) },
  }));
  await expect(probeRecoveryInbox(scope, () => true)).resolves.toBeUndefined();
  expect(mockCall.mock.calls).toEqual([[{
    action: 'probe', householdId: 'home', memberId: 'member', publicKey: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
  }]]);
  expect(flags).toEqual(original);
  expect(mockSave).not.toHaveBeenCalled();
  expect(mockRemove).not.toHaveBeenCalled();
  expect(mockChallenge).not.toHaveBeenCalled();
  expect(mockQuery).not.toHaveBeenCalled();
});

it('전환 준비는 저장된 키를 다시 검증하고 같은 가구의 일회용 응답만 확인한다', async () => {
  const scope = requireClientSessionScope();
  const messageId = randomBytes(32).toString('hex');
  const proof = randomBytes(32).toString('hex');
  mockRead.mockResolvedValue(await crypto.subtle.importKey('raw', randomBytes(32), 'HKDF', false, ['deriveKey']));
  mockCall.mockImplementation(({ action, publicKey, householdId }) => {
    if (action === 'authorize') return response;
    if (action === 'prepare') {
      expect(mockOpen).toHaveBeenCalledTimes(1);
      const text = JSON.stringify(['device-prepare-v1', householdId, messageId, proof]);
      return { data: { action, messageId, ...seal(publicKey, householdId, messageId, text) } };
    }
    return { data: { action: 'confirm', ready: true } };
  });
  await prepareRecoveryInbox(scope, () => true);
  expect(mockCall.mock.calls).toEqual([
    [expected],
    [{ ...expected, action: 'prepare', publicKey: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) }],
    [{ ...expected, action: 'confirm', messageId, proof }],
  ]);
  expect(mockSave).not.toHaveBeenCalled();
  expect(mockRemove).not.toHaveBeenCalled();
  expect(Array.from(flags.values())).toEqual(['1']);
});

it('다른 가구·다른 요청·잘못된 증명·화면 이탈 때는 전환 준비를 확인하지 않는다', async () => {
  const scope = requireClientSessionScope();
  const messageId = 'a'.repeat(64);
  const proof = 'b'.repeat(64);
  const prepare = () => prepareRecoveryInbox(scope, () => true);
  mockRead.mockResolvedValueOnce(undefined);
  await expect(prepare()).rejects.toThrow('RECOVERY_KEY_MISSING');
  expect(mockCall).not.toHaveBeenCalled();
  mockRead.mockResolvedValue(await crypto.subtle.importKey('raw', randomBytes(32), 'HKDF', false, ['deriveKey']));
  for (const body of [
    ['device-check-v1', 'home', messageId, proof], ['device-prepare-v1', 'other', messageId, proof],
    ['device-prepare-v1', 'home', proof, proof], ['device-prepare-v1', 'home', messageId, 'not-hex'],
    ['device-prepare-v1', 'home', messageId, proof, 'extra'], null,
  ]) {
    mockCall.mockResolvedValueOnce(response).mockImplementationOnce(({ publicKey }) => ({
      data: { action: 'prepare', messageId, ...seal(publicKey, 'home', messageId, body ? JSON.stringify(body) : 'private') },
    }));
    await expect(prepare()).rejects.toEqual(new Error('DEVICE_PREPARE_INVALID'));
  }
  let active = true;
  mockCall.mockResolvedValueOnce(response).mockImplementationOnce(({ publicKey }) => {
    active = false;
    const text = JSON.stringify(['device-prepare-v1', 'home', messageId, proof]);
    return { data: { action: 'prepare', messageId, ...seal(publicKey, 'home', messageId, text) } };
  });
  await expect(prepareRecoveryInbox(scope, () => active)).rejects.toThrow('DEVICE_SESSION_CHANGED');
  expect(mockCall.mock.calls.some(([request]) => request.action === 'confirm')).toBe(false);
});

it('준비 확인 응답이 미완료이거나 다른 회원으로 바뀌면 성공으로 표시하지 않는다', async () => {
  const scope = requireClientSessionScope();
  const messageId = 'a'.repeat(64);
  mockRead.mockResolvedValue(await crypto.subtle.importKey('raw', randomBytes(32), 'HKDF', false, ['deriveKey']));
  let switched = false;
  mockCall.mockImplementation(({ action, publicKey }) => {
    if (action === 'authorize') return response;
    if (action === 'prepare') {
      const text = JSON.stringify(['device-prepare-v1', 'home', messageId, 'b'.repeat(64)]);
      return { data: { action, messageId, ...seal(publicKey, 'home', messageId, text) } };
    }
    if (switched) setClientSessionScope({ ...session, principalUid: 'other' });
    return { data: { action, ready: switched } };
  });
  await expect(prepareRecoveryInbox(scope, () => true)).rejects.toThrow('DEVICE_PREPARE_INCOMPLETE');
  switched = true;
  await expect(prepareRecoveryInbox(scope, () => true)).rejects.toThrow('DEVICE_SESSION_CHANGED');
});

it('등록 전·화면 이탈·다른 문구·세션 교체에서는 알림 암호화 확인에 성공하지 않는다', async () => {
  const scope = requireClientSessionScope();
  const probe = () => probeRecoveryInbox(scope, () => true);
  await expect(probe()).rejects.toThrow('RECOVERY_KEY_MISSING');
  await markRecovery(scope, true);
  mockRead.mockResolvedValue(await crypto.subtle.importKey('raw', randomBytes(32), 'HKDF', false, ['deriveKey']));
  await expect(probeRecoveryInbox(scope, () => false)).rejects.toThrow('DEVICE_SESSION_CHANGED');
  expect(mockCall).not.toHaveBeenCalled();
  await expect(probe()).rejects.toThrow('DEVICE_PROBE_INVALID');
  mockCall.mockImplementationOnce(({ publicKey, householdId }) => {
    const messageId = 'c'.repeat(64);
    const other = sealInboxMessage(publicKey, householdId, messageId, { actor: { householdId } });
    return { data: { action: 'probe', messageId, ...other } };
  });
  await expect(probe()).rejects.toThrow('DEVICE_PROBE_INVALID');
  mockCall.mockImplementationOnce(({ publicKey, householdId }) => {
    setClientSessionScope({ ...session, sessionGeneration: 2 });
    return { data: { action: 'probe', ...probeInbox(publicKey, householdId) } };
  });
  await expect(probe()).rejects.toThrow('DEVICE_SESSION_CHANGED');
});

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
