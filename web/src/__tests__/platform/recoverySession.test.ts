/** @jest-environment node */
import {
  clearClientSessionScope, requireClientSessionScope, setClientSessionScope, setClientSessionWriteBlocked,
} from '@/composition/clientSessionScope';
import { deviceBindings } from '@/platform/privacy/deviceBinding';
import { requestPrivateFields } from '@/platform/read-model/privateFieldRequests';
import { readWithPrivateFields } from '@/platform/read-model/privateFieldSnapshots';
import {
  getRecoverySession, installRecoveryKey, prepareRecoveryInbox, readLocalFields, verifyRecovery,
} from '@/platform/privacy/recoverySession';
import { affectsRecovery, markRecovery, recoveryEnabled } from '@/platform/privacy/recoveryMarker';
import { randomBytes } from 'node:crypto';

const mockCall = jest.fn();
const mockRead = jest.fn();
const mockSave = jest.fn();
const mockOpen = jest.fn();
const mockChallenge = jest.fn();
const mockQuery = jest.fn();
jest.mock('firebase/functions', () => ({ httpsCallable: () => mockCall }));
jest.mock('@/platform/firebase/firebasePublicConfig', () => ({ firebaseConfig: { projectId: 'demo' } }));
jest.mock('@/platform/functions-api/fidSafeFirebaseFunctions', () => ({ getFidSafeFirebaseFunctions: () => ({}) }));
jest.mock('@/composition/webQueryRuntime', () => ({ getHouseholdQueryClient: () => ({ execute: mockQuery }) }));
jest.mock('@/platform/performance/clientStartupDiagnostics', () => ({ isClientStartupInProgress: () => false }));
jest.mock('@/platform/read-model/firestoreReadModel', () => ({ readRecoveryChallenge: (...args: unknown[]) => mockChallenge(...args) }));
jest.mock('@/platform/privacy/householdRecovery', () => ({
  openLocalFields: (...args: unknown[]) => mockOpen(...args),
  readRecoveryKey: () => mockRead(), saveRecoveryKey: (...args: unknown[]) => mockSave(...args),
}));

const session = { sessionGeneration: 1, principalUid: 'user', householdId: 'home', memberId: 'member', accessMode: 'member' as const };
const expected = { action: 'authorize', householdId: 'home', memberId: 'member' };
const response = { data: { ...expected, principalUid: 'user' } };
const items = [{ path: 'households/home/assets/item', fields: { balance: 'ciphertext' } }];
const flags = new Map<string, string>();
const { seal, sealInboxMessage } = jest.requireActual<{
  seal(key: string, id: string, messageId: string, text: string): { packet: object };
  sealInboxMessage(key: string, id: string, messageId: string, data: object): { packet: object };
}>('../../../../functions/src/adapters/firebase/privacy/deviceOnly');
let incoming: CryptoKey;
beforeAll(async () => {
  incoming = await crypto.subtle.importKey('raw', randomBytes(32), 'HKDF', false, ['deriveKey']);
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

function pending<T>() {
  let resolve!: (result: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

it('홈의 첫 두 조회와 기기 키·권한 확인을 동시에 시작하고 원장 301건을 나눠도 한 번만 승인받는다', async () => {
  const scope = requireClientSessionScope();
  await markRecovery(scope);
  const key = pending<string>(), approval = pending<typeof response>(), ledger = pending<void>();
  mockRead.mockReturnValue(key.promise);
  mockCall.mockReturnValue(approval.promise);
  mockOpen.mockImplementation(async (_key, _home, batch) => ({
    items: batch.map(({ fields }: typeof items[number]) => fields),
  }));
  const doc = (path: string, fields: Record<string, string>) => ({
    ref: { path: 'households/home/' + path }, data: () => ({ privateFieldsV1: fields }), get: jest.fn(),
  });
  const range = jest.fn(async () => {
    await ledger.promise;
    return { docs: Array.from({ length: 301 }, (_, i) => doc('ledgerTransactions/' + i, { merchant: String(i) })) };
  });
  const catalog = jest.fn(async () => doc('categoryCatalog/current', { categories: 'catalog' }));
  const rows = readWithPrivateFields(range, class {}, 'lite-query')(undefined, scope);
  const categories = readWithPrivateFields(catalog, class {})(undefined, scope);
  await new Promise(resolve => setImmediate(resolve));
  expect(range).toHaveBeenCalledTimes(1);
  expect(catalog).toHaveBeenCalledTimes(1);
  expect(mockRead).toHaveBeenCalled();
  expect(mockCall.mock.calls).toEqual([[expected]]);
  key.resolve('key');
  await new Promise(resolve => setImmediate(resolve));
  expect(mockOpen).not.toHaveBeenCalled();
  approval.resolve(response);
  expect((await categories).data()).toEqual({ categories: 'catalog' });
  ledger.resolve();
  const documents = (await rows).docs;
  expect(documents[300].data()).toEqual({ merchant: '300' });
  expect(mockOpen.mock.calls.map(call => call[2].length)).toEqual([1, 100, 100, 100, 1]);
  expect(mockCall.mock.calls).toEqual([[expected]]);
  await readLocalFields(scope, items);
  expect(mockCall).toHaveBeenCalledTimes(2);
  expect(mockQuery).not.toHaveBeenCalled();
});

it('공유한 승인이 거절되면 모든 읽기를 막고 다음 요청은 다시 확인한다', async () => {
  const scope = requireClientSessionScope();
  await markRecovery(scope);
  const read = () => readLocalFields(scope, items);
  mockCall.mockResolvedValueOnce({ data: { ...response.data, memberId: 'other' } });
  await Promise.all([expect(read()).rejects.toThrow('DEVICE_ACCESS_DENIED'),
    expect(read()).rejects.toThrow('DEVICE_ACCESS_DENIED')]);
  expect(mockCall).toHaveBeenCalledTimes(1);
  expect(mockOpen).not.toHaveBeenCalled();
  await read();
  expect(mockCall).toHaveBeenCalledTimes(2);
  expect(mockOpen).toHaveBeenCalledTimes(1);
});

it.each(['binding', 'storage', 'blocked'])('첫 조회 대기 중 기기 권한이 바뀌면(%s) 준비한 키를 쓰지 않는다', async change => {
  const scope = requireClientSessionScope();
  await markRecovery(scope);
  const received = pending<void>();
  const read = readWithPrivateFields(async () => {
    await received.promise;
    return { ref: { path: items[0].path }, data: () => ({ privateFieldsV1: items[0].fields }), get: jest.fn() };
  }, class {});
  const result = read(undefined, scope);
  await new Promise(resolve => setImmediate(resolve));
  expect(mockCall.mock.calls).toEqual([[expected]]);
  if (change === 'binding') deviceBindings.delete(scope);
  if (change === 'storage') flags.clear();
  if (change === 'blocked') setClientSessionWriteBlocked(scope, true);
  received.resolve();
  await expect(result).rejects.toThrow();
  expect(mockOpen).not.toHaveBeenCalled();
  expect(mockQuery).not.toHaveBeenCalled();
});

it('같은 사용자가 다시 로그인해도 이전 세션의 승인에 합류하거나 이전 결과를 열지 않는다', async () => {
  const scope = requireClientSessionScope();
  await markRecovery(scope);
  const approval = pending<typeof response>();
  mockCall.mockReturnValueOnce(approval.promise);
  const old = readLocalFields(scope, items);
  await new Promise(resolve => setImmediate(resolve));
  setClientSessionScope(session);
  const fresh = readLocalFields(requireClientSessionScope(), items);
  expect(mockCall).toHaveBeenCalledTimes(2);
  approval.resolve(response);
  await expect(old).rejects.toThrow('DEVICE_SESSION_CHANGED');
  await fresh;
  expect(mockOpen).toHaveBeenCalledTimes(1);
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

it('다른 회원의 변경과 같은 기기의 검사 시각은 현재 가구의 연결 상태를 바꾸지 않는다', async () => {
  const scope = requireClientSessionScope();
  await markRecovery(scope);
  const name = Array.from(flags.keys())[0];
  expect(await affectsRecovery(scope, name)).toBe(true);
  expect(await affectsRecovery(scope, name + ':checked')).toBe(false);
  expect(await affectsRecovery(scope, null)).toBe(true);
  expect(await affectsRecovery({ ...scope, memberId: 'other' }, name)).toBe(false);
  expect(await affectsRecovery({ ...scope, householdId: 'other' }, name)).toBe(false);
});

it('연결을 해제한 기기는 저장된 키가 있어도 수신 검사를 다시 시작하지 않는다', async () => {
  const scope = requireClientSessionScope();
  await markRecovery(scope);
  flags.forEach((_, key) => flags.set(key, 'removed'));
  const original = new Map(flags);
  await expect(prepareRecoveryInbox(scope, () => true)).rejects.toThrow('RECOVERY_KEY_MISSING');
  expect(mockCall).not.toHaveBeenCalled();
  expect(mockRead).not.toHaveBeenCalled();
  expect(flags).toEqual(original);
  expect(mockSave).not.toHaveBeenCalled();
  expect(mockChallenge).not.toHaveBeenCalled();
  expect(mockQuery).not.toHaveBeenCalled();
});

it('카테고리를 검증하는 동안 다른 탭에서 연결을 해제하면 이전 상태를 덮어쓰지 않는다', async () => {
  const scope = requireClientSessionScope();
  await markRecovery(scope);
  mockOpen.mockImplementationOnce(() => {
    flags.forEach((_, key) => flags.set(key, 'removed'));
    return { items: [{ categories: [] }] };
  });
  await expect(prepareRecoveryInbox(scope, () => true)).rejects.toThrow('RECOVERY_KEY_MISSING');
  expect(Array.from(flags.values())).toEqual(['removed']);
  expect(mockCall.mock.calls).toEqual([[expected]]);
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
  expect(mockRead).toHaveBeenCalledTimes(1);
  expect(mockQuery).not.toHaveBeenCalled();
  expect(mockSave).not.toHaveBeenCalled();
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

it('화면 이탈·잘못된 응답·일반 결제·세션 교체는 수신 준비 증명으로 사용하지 않는다', async () => {
  const scope = requireClientSessionScope();
  const prepare = () => prepareRecoveryInbox(scope, () => true);
  await markRecovery(scope);
  mockRead.mockResolvedValue(await crypto.subtle.importKey('raw', randomBytes(32), 'HKDF', false, ['deriveKey']));
  await expect(prepareRecoveryInbox(scope, () => false)).rejects.toThrow('DEVICE_SESSION_CHANGED');
  expect(mockCall).not.toHaveBeenCalled();
  await expect(prepare()).rejects.toThrow('DEVICE_PREPARE_INVALID');
  mockCall.mockResolvedValueOnce(response).mockImplementationOnce(({ publicKey, householdId }) => {
    const messageId = 'c'.repeat(64);
    const other = sealInboxMessage(publicKey, householdId, messageId, { actor: { householdId } });
    return { data: { action: 'prepare', messageId, ...other } };
  });
  await expect(prepare()).rejects.toThrow('DEVICE_PREPARE_INVALID');
  mockCall.mockResolvedValueOnce(response).mockImplementationOnce(() => {
    setClientSessionScope({ ...session, sessionGeneration: 2 });
    return { data: {} };
  });
  await expect(prepare()).rejects.toThrow('DEVICE_SESSION_CHANGED');
  expect(mockCall.mock.calls.some(([request]) => request.action === 'confirm')).toBe(false);
});

it('등록과 재확인 후 일반 조회도 매번 권한만 서버에 요청하고 기기에서 엽니다', async () => {
  const scope = getRecoverySession('home', 'member');
  const current = () => true;
  await installRecoveryKey(scope, incoming, current);
  expect(mockOpen.mock.calls.map(args => args[0])).toEqual([incoming, 'reloaded']);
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
  expect(mockSave).toHaveBeenCalledTimes(1);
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

it('카테고리 검증이나 저장 실패로 등록되지 않고 관리자와 이전 세션은 차단됩니다', async () => {
  const scope = requireClientSessionScope();
  const register = () => installRecoveryKey(scope, incoming, () => true);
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
