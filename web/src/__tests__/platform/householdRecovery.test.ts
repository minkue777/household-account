/** @jest-environment node */
import { createPublicKey, publicEncrypt, randomBytes } from 'node:crypto';
import { clearClientSessionScope, setClientSessionScope } from '@/composition/clientSessionScope';
import { createSessionKey } from '@/platform/privacy/deviceKeys';
import { createInboxReceiver } from '@/platform/privacy/deviceInbox';
import {
  canInviteDevice, openLocalFields, readRecoveryKey, saveRecoveryKey, unwrapEnrollmentKey,
  type RecoveryScope,
} from '@/platform/privacy/householdRecovery';

jest.mock('firebase-admin/firestore', () => ({
  Timestamp: jest.requireActual('firebase/firestore/lite').Timestamp,
}), { virtual: true });
jest.mock('../../../../functions/src/observability/interactiveLatency', () => ({}));
const { sealField, sealCaptureFields } = jest.requireActual<{
  sealField(key: Buffer, id: string, path: string, name: string, value: unknown): string;
  sealCaptureFields(publicKey: string, id: string, path: string, fields: Record<string, unknown>): Record<string, string>;
}>('../../../../functions/src/adapters/firebase/privacy/fieldCipher');

const scope = { projectId: 'demo', householdId: 'home', principalUid: 'uid', memberId: 'member' };
const master = randomBytes(32);
const path = 'households/home/ledgerTransactions/item';
function row(doc = path, name = 'amount', value: unknown = 3100) {
  return { path: doc, fields: { [name]: sealField(master, 'home', doc, name, value) } };
}
let device: Awaited<ReturnType<typeof createSessionKey>>;
beforeAll(async () => { device = await createSessionKey(); }, 30_000);
function wrap(secret = master, version = 'household-enroll-v1') {
  return publicEncrypt({
    key: createPublicKey({ key: Buffer.from(device.publicKey, 'base64'), format: 'der', type: 'spki' }),
    oaepHash: 'sha256',
    oaepLabel: Buffer.from(JSON.stringify([version, scope.householdId, scope.principalUid, scope.memberId, device.keyId])),
  }, secret).toString('base64');
}
function login(user: RecoveryScope = scope, readOnly = false) {
  setClientSessionScope({ ...user, sessionGeneration: 1, accessMode: readOnly ? 'administrator-readonly' : 'member' });
}
beforeEach(() => login());
afterEach(clearClientSessionScope);

it('안드로이드 수신 공개키로 저장된 개인 잔액은 본인 문서만 기기에서 연다', async () => {
  const key = await unwrapEnrollmentKey(scope, device, wrap());
  const { publicKey } = await createInboxReceiver(key, 'home');
  const balance = (id: string) => {
    const path = 'households/home/localCurrencyBalances/' + id;
    return { path, fields: sealCaptureFields(publicKey, 'home', path, { balanceInWon: 98765 }) };
  };
  await expect(openLocalFields(key, 'home', [balance('android-member')])).resolves.toEqual({ items: [{ balanceInWon: 98765 }] });
  for (const id of ['android-other', 'gyeonggi']) {
    await expect(openLocalFields(key, 'home', [balance(id)])).rejects.toThrow('DEVICE_FIELDS_INVALID');
  }
});

it('기존 서버 암호문을 읽고 가구 키는 내보내거나 원시 비트로 파생할 수 없다', async () => {
  const key = await unwrapEnrollmentKey(scope, device, wrap());
  expect(key.extractable).toBe(false);
  expect(key.algorithm.name).toBe('HKDF');
  expect(key.usages).toEqual(['deriveKey']);
  await expect(crypto.subtle.exportKey('raw', key)).rejects.toThrow();
  const asset = 'households/home/assets/gold/positions/one';
  const when = new Date('2026-12-18T00:00:00.125Z');
  const items = [
    row(), { path: asset, fields: { ...row(asset, 'quantity', 2.5).fields, ...row(asset, 'memo', '금 🪙').fields } },
    row('recurring_expenses/one', 'tags', ['한글', false, null]), row('dividend_events/one', 'when', when),
    row('households/home/categoryCatalog/current', 'categories', [{ name: '식비' }]),
  ];
  await expect(openLocalFields(key, 'home', items)).resolves.toEqual({ items: [
    { amount: 3100 }, { quantity: 2.5, memo: '금 🪙' }, { tags: ['한글', false, null] },
    { when: { __privateTimestamp: [Math.floor(when.getTime() / 1000), 125000000] } }, { categories: [{ name: '식비' }] },
  ] });
});

it('등록 응답의 버전·길이·정규 인코딩·변조·가구·회원을 검증하고 오류에 입력을 남기지 않는다', async () => {
  const envelope = wrap();
  const invalid = new Error('DEVICE_ENROLL_INVALID');
  const changed = envelope.slice(0, -1) + (envelope.endsWith('a') ? 'b' : 'a');
  for (const malformed of [
    changed, envelope.slice(1), envelope + '=', envelope + '\n', wrap(master, 'household-enroll-v2'),
    wrap(randomBytes(31)), wrap(randomBytes(16)),
  ]) await expect(unwrapEnrollmentKey(scope, device, malformed)).rejects.toEqual(invalid);
  for (const difference of [{ householdId: 'other' }, { projectId: '' }, { memberId: '..' }, { principalUid: 'other' }]) {
    await expect(unwrapEnrollmentKey({ ...scope, ...difference }, device, envelope)).rejects.toEqual(invalid);
  }
});

it('다른 가구, 내부 문서, 필드 바꿔치기, 불완전한 묶음은 일부 결과도 돌려주지 않는다', async () => {
  const key = await unwrapEnrollmentKey(scope, device, wrap());
  const first = row();
  const bad = new Error('DEVICE_FIELDS_INVALID');
  for (const item of [
    row('households/else/ledgerTransactions/item'), row('households/home/captureRecords/item'),
    row('households/home/assets/../positions/one'), row('households/home/categoryCatalog/past'),
    row('households/home/assets/one/secret/one'), row('shortcutReceipts/item'),
    row(path, '__proto__'), row(path, 'constructor'), row(path, 'privateFieldsV1'), row(path, 'x.y'),
    { ...first, path: path + '2' }, { path, fields: { memo: first.fields.amount } }, { path, fields: {} },
    { path, fields: { amount: 'broken' } }, { path, fields: { ...first.fields, memo: first.fields.amount + '=' } },
    { path, fields: Object.fromEntries(Array.from({ length: 129 }, (_, i) => ['field' + i, first.fields.amount])) },
  ]) await expect(openLocalFields(key, 'home', [first, item])).rejects.toEqual(bad);
  await expect(openLocalFields(key, 'other', [first])).rejects.toEqual(bad);
  await expect(openLocalFields(key, 'home', [])).rejects.toEqual(bad);
  await expect(openLocalFields(key, 'home', Array(101).fill(first))).rejects.toEqual(bad);
  const other = await unwrapEnrollmentKey(scope, device, wrap(randomBytes(32)));
  await expect(openLocalFields(other, 'home', [first])).rejects.toEqual(bad);
  const pending = openLocalFields(key, 'home', [first]);
  login();
  await expect(pending).rejects.toEqual(bad);
});

// Node에는 IndexedDB가 없어, 요청과 트랜잭션 확정 사이의 사용자 전환을 재현합니다.
describe('기기의 가구 키 보관', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  const keys = new Map<string, unknown>();
  let beforeResult: (() => void) | undefined;
  beforeEach(() => {
    beforeResult = undefined;
    keys.clear();
    const db = {
      close() {},
      transaction() {
        let aborted = false;
        const tx = {
          abort() { aborted = true; },
          objectStore() {
            return {
              add(key: unknown, id: string) {
                return request(() => {
                  if (keys.has(id)) return tx.abort();
                  keys.set(id, structuredClone(key));
                });
              },
              get(id: string) { return request(() => {}, structuredClone(keys.get(id))); },
            };
          },
        } as unknown as IDBTransaction;
        function request(commit: () => void, result?: unknown) {
          const req = { result } as IDBRequest;
          queueMicrotask(() => {
            beforeResult?.();
            req.onsuccess?.(new Event('success'));
            if (!aborted) commit();
            if (aborted) tx.onabort?.(new Event('abort'));
            else tx.oncomplete?.(new Event('complete'));
          });
          return req;
        }
        return tx;
      },
    };
    Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: {
      open() {
        const req = { result: db } as unknown as IDBOpenDBRequest;
        queueMicrotask(() => req.onsuccess?.(new Event('success')));
        return req;
      },
    } });
  });
  afterEach(() => {
    if (original) Object.defineProperty(globalThis, 'indexedDB', original);
    else Reflect.deleteProperty(globalThis, 'indexedDB');
  });

  it('이전 버전이 직접 저장한 읽기 전용 키는 덮어쓰지 않고 그대로 읽는다', async () => {
    const id = JSON.stringify([scope.projectId, scope.householdId, scope.principalUid, scope.memberId]);
    const originalKey = await crypto.subtle.importKey('raw', master, 'HKDF', false, ['deriveKey']);
    keys.set(id, originalKey);
    const saved = await readRecoveryKey(scope);
    expect(canInviteDevice(saved!)).toBe(false);
    await expect(openLocalFields(saved!, 'home', [row()])).resolves.toEqual({ items: [{ amount: 3100 }] });
    expect(keys.get(id)).toBe(originalKey);
  });

  it('원래 키를 덮어쓰지 않으며 프로젝트·가구·계정·회원별로 격리한다', async () => {
    const key = await unwrapEnrollmentKey(scope, device, wrap());
    await expect(readRecoveryKey(scope)).resolves.toBeUndefined();
    await saveRecoveryKey(scope, key, () => true);
    const other = await unwrapEnrollmentKey(scope, device, wrap(randomBytes(32)));
    await expect(saveRecoveryKey(scope, other, () => true)).rejects.toThrow('RECOVERY_STORAGE_UNAVAILABLE');
    for (const field of Object.keys(scope)) {
      const different = { ...scope, [field]: 'other' };
      login(different);
      await expect(readRecoveryKey(different)).resolves.toBeUndefined();
      await expect(saveRecoveryKey(different, key, () => true)).rejects.toThrow();
    }
    login(scope, true);
    await expect(readRecoveryKey(scope)).rejects.toThrow();
    await expect(saveRecoveryKey(scope, key, () => true)).rejects.toThrow();
    login();
    const saved = await readRecoveryKey(scope);
    expect(saved).not.toBe(key);
    expect(canInviteDevice(saved!)).toBe(true);
    await expect(openLocalFields(saved!, 'home', [row()])).resolves.toEqual({ items: [{ amount: 3100 }] });
    expect(keys.size).toBe(1);
  });

  it('작업 취소 또는 같은 사용자로 재로그인하면 진행 중인 저장·조회를 폐기한다', async () => {
    const key = await unwrapEnrollmentKey(scope, device, wrap());
    let current = true;
    beforeResult = () => { current = false; };
    await expect(saveRecoveryKey(scope, key, () => current)).rejects.toThrow();
    beforeResult = undefined;
    await expect(readRecoveryKey(scope)).resolves.toBeUndefined();
    await saveRecoveryKey(scope, key, () => true);
    beforeResult = () => login();
    await expect(readRecoveryKey(scope)).rejects.toThrow();
    beforeResult = undefined;
    await expect(readRecoveryKey(scope)).resolves.toBeDefined();
    clearClientSessionScope();
    await expect(readRecoveryKey(scope)).rejects.toThrow();
  });
});
