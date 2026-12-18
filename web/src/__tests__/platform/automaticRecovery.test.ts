/** @jest-environment node */
import { constants, createHash, createPublicKey, publicEncrypt, randomBytes } from 'node:crypto';
import { clearClientSessionScope, requireClientSessionScope, setClientSessionScope } from '@/composition/clientSessionScope';
import { ensureAutomaticRecovery } from '@/platform/privacy/automaticRecovery';
import { deviceBindings } from '@/platform/privacy/deviceBinding';
import { createSessionKey } from '@/platform/privacy/deviceKeys';
import { recoveryEnabled } from '@/platform/privacy/recoveryMarker';
import { unwrapEnrollmentKey, wrapForInvitedDevice } from '@/platform/privacy/householdRecovery';
import {
  activeRecoveryKey, hasRecoveryKey, installRecoveryKey, keyScope, readLocalFields,
} from '@/platform/privacy/recoverySession';

const mockCall = jest.fn();
const mockChallenge = jest.fn();
jest.mock('firebase/functions', () => ({ httpsCallable: () => mockCall }));
jest.mock('@/platform/functions-api/fidSafeFirebaseFunctions', () => ({ getFidSafeFirebaseFunctions: () => ({}) }));
jest.mock('@/platform/firebase/firebasePublicConfig', () => ({ firebaseConfig: { projectId: 'demo' } }));
jest.mock('@/platform/read-model/firestoreReadModel', () => ({ readRecoveryChallenge: () => mockChallenge() }));
jest.mock('firebase-admin/firestore', () => ({ Timestamp: jest.requireActual('firebase/firestore/lite').Timestamp }), { virtual: true });
jest.mock('../../../../functions/src/observability/interactiveLatency', () => ({}));
const { sealField } = jest.requireActual<{
  sealField(key: Buffer, id: string, path: string, name: string, value: unknown): string;
}>('../../../../functions/src/adapters/firebase/privacy/fieldCipher');

const actor = { householdId: 'home', principalUid: 'user', memberId: 'member' };
const master = randomBytes(32);
const path = 'households/home/categoryCatalog/current';
const categories = [{ name: '식비' }];
const challenge = { path, fields: { categories: sealField(master, 'home', path, 'categories', categories) } };
type SessionKey = Awaited<ReturnType<typeof createSessionKey>>;
let device: SessionKey;
let next: SessionKey;

function login(binding = device) {
  setClientSessionScope({ ...actor, accessMode: 'member', sessionGeneration: 1 });
  const scope = requireClientSessionScope();
  deviceBindings.set(scope, binding);
  return scope;
}

function envelope(secret = master, uid = actor.principalUid) {
  const { keyId, publicKey } = device;
  const wrappedKey = publicEncrypt({
    key: createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' }),
    padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256',
    oaepLabel: Buffer.from(JSON.stringify(['household-enroll-v1', actor.householdId, uid, actor.memberId, keyId])),
  }, secret).toString('base64');
  return { action: 'enroll', ...actor, keyId, wrappedKey };
}

// Node에서 저장소만 대체합니다. 저장한 키는 다시 읽을 때 별도 객체로 복원합니다.
const flags = new Map<string, string>();
type Stored = { key: CryptoKey; transfer: { protector: CryptoKey; wrapped: ArrayBuffer } };
const keys = new Map<string, Stored>();
const database = {
  close() {},
  transaction() {
    const tx = {
      oncomplete: () => {},
      objectStore: () => ({
        get: (id: string) => ({ result: structuredClone(keys.get(id)) }),
        add(key: Stored, id: string) {
          if (keys.has(id)) throw new Error('duplicate');
          keys.set(id, structuredClone(key));
          return {};
        },
      }),
    };
    queueMicrotask(() => tx.oncomplete());
    return tx;
  },
};

beforeAll(async () => {
  [device, next] = await Promise.all([createSessionKey(), createSessionKey()]);
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage: {
    getItem: (id: string) => flags.get(id) ?? null,
    setItem: (id: string, value: string) => flags.set(id, value),
    removeItem: (id: string) => flags.delete(id),
  } } });
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: {
    open() {
      const request = { result: database, onsuccess: () => {} };
      queueMicrotask(() => request.onsuccess());
      return request;
    },
  } });
}, 30_000);
beforeEach(() => {
  keys.clear();
  flags.clear();
  mockChallenge.mockReset().mockResolvedValue(challenge);
  mockCall.mockReset().mockImplementation(({ action }) => {
    if (action === 'authorize') return { data: { action, ...actor } };
    if (action === 'enroll') return { data: envelope() };
    throw new Error('unexpected request');
  });
});
afterEach(clearClientSessionScope);
afterAll(() => {
  Reflect.deleteProperty(globalThis, 'indexedDB');
  Reflect.deleteProperty(globalThis, 'window');
});

it('동시 로그인 처리에서 한 번만 등록하고 다음 로그인에서도 기존 키로 읽는다', async () => {
  const scope = login();
  await Promise.all([ensureAutomaticRecovery(scope), ensureAutomaticRecovery(scope)]);
  expect(await recoveryEnabled(scope)).toBe(true);
  expect(await hasRecoveryKey(scope)).toBe(true);
  expect(mockChallenge).toHaveBeenCalledTimes(2);
  expect(Array.from(keys.values(), value => value.key)).toEqual([expect.objectContaining({
    type: 'secret', extractable: false, usages: ['deriveKey'], algorithm: { name: 'HKDF' },
  })]);
  const { transfer } = Array.from(keys.values())[0];
  expect(transfer.protector.extractable).toBe(false);
  expect(Buffer.from(transfer.wrapped).includes(master)).toBe(false);
  const again = login(next);
  await ensureAutomaticRecovery(again);
  await expect(readLocalFields(again, [challenge])).resolves.toEqual({ items: [{ categories }] });
  expect(mockCall.mock.calls.filter(([request]) => request.action === 'enroll')).toEqual([
    [{ action: 'enroll', householdId: 'home', memberId: 'member', devicePublicKey: device.publicKey }],
  ]);
});

it('다른 가구원이 초대 코드를 입력하면 지정한 기기에서만 기존 가계부를 열 수 있다', async () => {
  const scope = login();
  await ensureAutomaticRecovery(scope);
  const target = { principalUid: 'second', memberId: 'second-member', devicePublicKey: next.publicKey, keyId: next.keyId };
  const code = '7H8K29MF';
  const key = (await activeRecoveryKey(scope))!;
  const sealed = await wrapForInvitedDevice(key, keyScope(scope), code, target);
  await expect(unwrapEnrollmentKey(keyScope(scope), next, sealed, code)).rejects.toThrow();
  const peer = { householdId: actor.householdId, principalUid: target.principalUid, memberId: target.memberId };
  setClientSessionScope({ ...peer, accessMode: 'member', sessionGeneration: 2 });
  const recipient = requireClientSessionScope();
  deviceBindings.set(recipient, next);
  const receiver = keyScope(recipient);
  await expect(wrapForInvitedDevice(key, receiver, code, target)).rejects.toThrow();
  await expect(unwrapEnrollmentKey(receiver, next, sealed, 'AAAA2222')).rejects.toThrow();
  await expect(unwrapEnrollmentKey(receiver, device, sealed, code)).rejects.toThrow();
  expect(await hasRecoveryKey(recipient)).toBe(false);
  mockCall.mockImplementation(({ action }) => {
    if (action !== 'authorize') throw new Error('unexpected request');
    return { data: { action, ...peer } };
  });
  await installRecoveryKey(recipient, await unwrapEnrollmentKey(receiver, next, sealed, code), () => true);
  await expect(readLocalFields(recipient, [challenge])).resolves.toEqual({ items: [{ categories }] });
  expect(keys.size).toBe(2);
});

it.each(['householdId', 'memberId', 'principalUid', 'keyId', 'wrappedKey', 'label'])(
  '응답의 %s가 바뀌면 가구 키를 저장하지 않는다', async field => {
    const scope = login();
    const data = field === 'label' ? envelope(master, 'other') : envelope();
    if (field === 'wrappedKey') data.wrappedKey = randomBytes(384).toString('base64');
    else if (field === 'keyId') data.keyId = next.keyId;
    else if (field !== 'label') Object.assign(data, { [field]: 'other' });
    mockCall.mockResolvedValueOnce({ data });
    await expect(ensureAutomaticRecovery(scope)).rejects.toThrow();
    expect(keys.size).toBe(0);
    expect(await recoveryEnabled(scope)).toBe(false);
  },
);

it('정상 봉투라도 기존 카테고리를 열 수 없는 키는 저장하지 않고 다음 시도에서 복구한다', async () => {
  const scope = login();
  mockCall.mockResolvedValueOnce({ data: envelope(randomBytes(32)) });
  await expect(ensureAutomaticRecovery(scope)).rejects.toThrow();
  expect(mockChallenge).toHaveBeenCalledTimes(1);
  expect(keys.size).toBe(0);
  await ensureAutomaticRecovery(scope);
  expect(await recoveryEnabled(scope)).toBe(true);
});

it('저장 직후 재검증이 중단되면 키를 다시 받지 않고 저장된 키를 검증한 뒤 활성화한다', async () => {
  const scope = login();
  mockChallenge.mockResolvedValueOnce(challenge).mockRejectedValueOnce(new Error('offline'));
  await expect(ensureAutomaticRecovery(scope)).rejects.toThrow();
  expect(await hasRecoveryKey(scope)).toBe(true);
  expect(await recoveryEnabled(scope)).toBe(false);
  mockCall.mockClear();
  await ensureAutomaticRecovery(scope);
  expect(await recoveryEnabled(scope)).toBe(true);
  expect(mockCall.mock.calls.some(([request]) => request.action === 'enroll')).toBe(false);
});

it('기기 전용 수신에서 연결 표시만 누락되면 기존 키로 암호문을 검증한 뒤 표시만 복구한다', async () => {
  const scope = login();
  await ensureAutomaticRecovery(scope);
  const marker = Array.from(flags.keys())[0];
  const saved = Array.from(keys.values())[0];
  const again = login(next);
  mockCall.mockClear();
  flags.set(marker, 'removed');
  await expect(activeRecoveryKey(again)).resolves.toBeUndefined();
  expect(mockCall).not.toHaveBeenCalled();
  flags.clear();
  mockChallenge.mockRejectedValueOnce(new Error('offline'));
  await expect(activeRecoveryKey(again)).rejects.toThrow('offline');
  expect(flags.size).toBe(0);
  await expect(activeRecoveryKey(again)).resolves.toBeDefined();
  expect(await recoveryEnabled(again)).toBe(true);
  expect(Array.from(keys.values())[0]).toBe(saved);
  expect(mockCall.mock.calls.map(([request]) => request.action)).toEqual(['authorize', 'authorize']);
});

it('응답이 오기 전 같은 회원이 다시 로그인하면 옛 응답을 저장하지 않는다', async () => {
  const scope = login();
  mockCall.mockImplementationOnce(() => {
    login(next);
    return { data: envelope() };
  });
  await expect(ensureAutomaticRecovery(scope)).rejects.toThrow();
  expect(keys.size).toBe(0);
  expect(await recoveryEnabled(requireClientSessionScope())).toBe(false);
});

it('이전 버전에서 해제한 기기는 재로그인만으로 자동 발급하지 않으며 직접 연결할 수 있다', async () => {
  const marker = 'household-recovery-v1:' + createHash('sha256')
    .update(JSON.stringify([actor.principalUid, actor.householdId, actor.memberId])).digest('base64');
  flags.set(marker, 'removed');
  const again = login();
  await ensureAutomaticRecovery(again);
  expect(mockCall).not.toHaveBeenCalled();
  expect(await hasRecoveryKey(again)).toBe(false);
  expect(await recoveryEnabled(again)).toBe(false);
  expect(flags.get(marker)).toBe('removed');
  await ensureAutomaticRecovery(again, true);
  expect(await hasRecoveryKey(again)).toBe(true);
  expect(flags.get(marker)).toBe('1');
});
