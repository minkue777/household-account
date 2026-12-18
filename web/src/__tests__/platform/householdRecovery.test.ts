/** @jest-environment node */
import { createCipheriv, randomBytes } from 'node:crypto';
import { clearClientSessionScope, setClientSessionScope } from '@/composition/clientSessionScope';
import {
  importRecoveryKey, openLocalFields, readRecoveryKey, removeRecoveryKey, saveRecoveryKey,
  type RecoveryScope,
} from '@/platform/privacy/householdRecovery';

jest.mock('firebase-admin/firestore', () => ({
  Timestamp: jest.requireActual('firebase/firestore/lite').Timestamp,
}), { virtual: true });
jest.mock('../../../../functions/src/observability/interactiveLatency', () => ({}));
const { sealField } = jest.requireActual<{
  sealField(key: Buffer, id: string, path: string, name: string, value: unknown): string;
}>('../../../../functions/src/adapters/firebase/privacy/fieldCipher');

const scope = { projectId: 'demo', householdId: 'home', principalUid: 'uid', memberId: 'member' };
const master = randomBytes(32);
const path = 'households/home/ledgerTransactions/item';
function row(doc = path, name = 'amount', value: unknown = 3100) {
  return { path: doc, fields: { [name]: sealField(master, 'home', doc, name, value) } };
}
function wrap(secret = master) {
  const code = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', code, iv);
  cipher.setAAD(Buffer.from(JSON.stringify(['household-recovery-v1', 'demo', 'home'])));
  const bytes = Buffer.concat([iv, cipher.update(secret), cipher.final(), cipher.getAuthTag()]);
  return ['gk1.' + bytes.toString('base64url'), code.toString('base64url')] as const;
}
function login(user: RecoveryScope = scope, readOnly = false) {
  setClientSessionScope({ ...user, sessionGeneration: 1, accessMode: readOnly ? 'administrator-readonly' : 'member' });
}
beforeEach(() => login());
afterEach(clearClientSessionScope);

it('기존 서버 암호문을 읽고 가구 키는 내보내거나 원시 비트로 파생할 수 없다', async () => {
  const key = await importRecoveryKey(scope, ...wrap());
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

it('복구 봉투의 버전·길이·정규 인코딩·인증 태그·프로젝트·가구를 검증하고 오류에 입력을 남기지 않는다', async () => {
  const [envelope, code] = wrap();
  const invalid = 'RECOVERY_KEY_INVALID';
  const changed = envelope.slice(0, -1) + (envelope.endsWith('a') ? 'b' : 'a');
  for (const [e, c] of [
    [envelope, wrap()[1]], [changed, code], [envelope.slice(1), code], [envelope, code + '='],
    [envelope, code.slice(0, -1) + 'B'], [envelope + '\n', code], wrap(randomBytes(31)),
  ]) await expect(importRecoveryKey(scope, e, c)).rejects.toEqual(new Error(invalid));
  for (const difference of [{ householdId: 'other' }, { projectId: 'other' }, { memberId: '..' }, { principalUid: '' }]) {
    await expect(importRecoveryKey({ ...scope, ...difference }, envelope, code)).rejects.toEqual(new Error(invalid));
  }
});

it('다른 가구, 내부 문서, 필드 바꿔치기, 불완전한 묶음은 일부 결과도 돌려주지 않는다', async () => {
  const key = await importRecoveryKey(scope, ...wrap());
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
  const other = await importRecoveryKey(scope, ...wrap(randomBytes(32)));
  await expect(openLocalFields(other, 'home', [first])).rejects.toEqual(bad);
  const pending = openLocalFields(key, 'home', [first]);
  login();
  await expect(pending).rejects.toEqual(bad);
});

// Node에는 IndexedDB가 없어, 요청과 트랜잭션 확정 사이의 사용자 전환을 재현합니다.
describe('기기의 가구 키 보관', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  let beforeResult: (() => void) | undefined;
  beforeEach(() => {
    beforeResult = undefined;
    const keys = new Map<string, CryptoKey>();
    const db = {
      close() {},
      transaction() {
        let aborted = false;
        const tx = {
          abort() { aborted = true; },
          objectStore() {
            return {
              add(key: CryptoKey, id: string) {
                return request(() => {
                  if (keys.has(id)) return tx.abort();
                  keys.set(id, structuredClone(key));
                });
              },
              get(id: string) { return request(() => {}, structuredClone(keys.get(id))); },
              delete(id: string) { return request(() => keys.delete(id)); },
            };
          },
        } as unknown as IDBTransaction;
        function request(commit: () => void, result?: CryptoKey) {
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

  it('원래 키를 덮어쓰지 않으며 프로젝트·가구·계정·회원별로 격리한다', async () => {
    const key = await importRecoveryKey(scope, ...wrap());
    await expect(readRecoveryKey(scope)).resolves.toBeUndefined();
    await saveRecoveryKey(scope, key, () => true);
    const other = await importRecoveryKey(scope, ...wrap(randomBytes(32)));
    await expect(saveRecoveryKey(scope, other, () => true)).rejects.toThrow('RECOVERY_STORAGE_UNAVAILABLE');
    for (const field of Object.keys(scope)) {
      const different = { ...scope, [field]: 'other' };
      login(different);
      await expect(readRecoveryKey(different)).resolves.toBeUndefined();
      await expect(saveRecoveryKey(different, key, () => true)).rejects.toThrow();
      await removeRecoveryKey(different);
    }
    login(scope, true);
    await expect(readRecoveryKey(scope)).rejects.toThrow();
    await expect(removeRecoveryKey(scope)).rejects.toThrow();
    login();
    const saved = await readRecoveryKey(scope);
    expect(saved).not.toBe(key);
    await expect(openLocalFields(saved!, 'home', [row()])).resolves.toEqual({ items: [{ amount: 3100 }] });
    await removeRecoveryKey(scope);
    await expect(readRecoveryKey(scope)).resolves.toBeUndefined();
  });

  it('작업 취소 또는 같은 사용자로 재로그인하면 진행 중인 저장·조회·삭제를 폐기한다', async () => {
    const key = await importRecoveryKey(scope, ...wrap());
    let current = true;
    beforeResult = () => { current = false; };
    await expect(saveRecoveryKey(scope, key, () => current)).rejects.toThrow();
    beforeResult = undefined;
    await expect(readRecoveryKey(scope)).resolves.toBeUndefined();
    await saveRecoveryKey(scope, key, () => true);
    beforeResult = () => login();
    await expect(readRecoveryKey(scope)).rejects.toThrow();
    await expect(removeRecoveryKey(scope)).rejects.toThrow();
    beforeResult = undefined;
    await expect(readRecoveryKey(scope)).resolves.toBeDefined();
    clearClientSessionScope();
    await expect(readRecoveryKey(scope)).rejects.toThrow();
  });
});
