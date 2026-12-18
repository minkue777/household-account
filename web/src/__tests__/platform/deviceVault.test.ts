/** @jest-environment node */
import { createDeviceKey, type DeviceBackup, type SealedPayload } from '@/platform/privacy/deviceKeys';
import { readDeviceKey, saveDeviceKey, syncDeviceDaily, type VaultScope } from '@/platform/privacy/deviceVault';

const { sealDevicePayload } = jest.requireActual<{
  sealDevicePayload(key: DeviceBackup, household: string, purpose: string, value: unknown): SealedPayload;
}>('../../../../functions/src/adapters/firebase/privacy/devicePilot');

// Node에는 IndexedDB가 없어 저장·범위 조회만 메모리로 대체합니다. 키와 암호문은 실제 구현을 사용합니다.
const stores = { keys: new Map<string, unknown>(), closings: new Map<string, unknown>() };
beforeEach(() => {
  stores.keys.clear();
  stores.closings.clear();
  const db = {
    close() {},
    transaction(name: keyof typeof stores) {
      const data = stores[name];
      const tx = {
        oncomplete: () => {},
        objectStore: () => ({
          put: (value: unknown, key: string[]) => ({ result: data.set(JSON.stringify(key), structuredClone(value)) }),
          get: (key: string[]) => ({ result: data.get(JSON.stringify(key)) }),
          openCursor: ([from, to]: [string, string]) => {
            const last = Array.from(data.keys()).filter(id => id >= from && id <= to).sort().pop();
            return { result: last ? { key: JSON.parse(last), value: data.get(last) } : null };
          },
        }),
      };
      queueMicrotask(() => tx.oncomplete());
      return tx;
    },
  };
  Object.assign(globalThis, {
    IDBKeyRange: { bound: (a: string[], b: string[]) => [JSON.stringify(a), JSON.stringify(b)] },
    indexedDB: { open: () => {
      const request = { result: db, onsuccess: () => {} };
      queueMicrotask(() => request.onsuccess());
      return request;
    } },
  });
});

let device: Awaited<ReturnType<typeof createDeviceKey>>;
let scope: VaultScope;
beforeAll(async () => {
  device = await createDeviceKey('home');
  scope = { householdId: 'home', principalUid: 'user', memberId: 'member', keyId: device.backup.keyId };
}, 30_000);

function day(n: number) {
  const localDate = '2026-12-' + String(n).padStart(2, '0');
  const sealed = sealDevicePayload(device.backup, scope.householdId, 'asset-closing:' + localDate, {
    localDate, calculatedAt: localDate + 'T14:55:00.000Z', sourceCheckpoint: 'scheduled-' + n,
    typeKeys: ['savings', 'bond'], ownerDisplayNames: { household: '가구', 'profile:old': '과거 명의' },
    assets: [{ assetId: 'asset', type: 'savings', currentBalance: n * 1000,
      ownerRef: { kind: 'household' }, lifecycleState: 'active', aggregateVersion: n }],
  });
  return { localDate, sealed };
}

it('저장한 키와 날짜별 암호문은 가구, 사용자, 가구원, 키가 모두 일치할 때만 복구한다', async () => {
  await saveDeviceKey(scope, device.key);
  const key = await readDeviceKey(scope);
  expect(key?.extractable).toBe(false);
  await syncDeviceDaily(scope, key!, async () => [day(1)]);
  for (const changed of [{ householdId: 'other' }, { principalUid: 'other' }, { memberId: 'other' }, { keyId: '0'.repeat(64) }]) {
    const other = { ...scope, ...changed };
    expect(await readDeviceKey(other)).toBeUndefined();
    expect(await syncDeviceDaily(other, key!, async () => [])).toBeUndefined();
  }
  const unsafe = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  await expect(saveDeviceKey(scope, unsafe)).rejects.toThrow('DEVICE_VAULT_KEY_INVALID');
});

it('동기화가 중단돼도 저장한 페이지 다음 날부터 재개하고 마지막 하루의 암호문만으로 잔액을 복구한다', async () => {
  const days = Array.from({ length: 12 }, (_, index) => day(index + 1));
  await expect(syncDeviceDaily(scope, device.key, async after => {
    if (after) throw new Error('network');
    return days.slice(0, 10);
  })).rejects.toThrow('network');
  const fetchPage = jest.fn(async (_after: string) => days.slice(10));
  const result = await syncDeviceDaily(scope, device.key, fetchPage);
  expect(fetchPage.mock.calls).toEqual([['2026-12-10']]);
  expect(result).toMatchObject({ total: 12000, byOwnerRefKey: { 'profile:old': 0 }, byType: { bond: 0 } });
  expect(Array.from(stores.closings.values())).toEqual(days.map(entry => entry.sealed));
  expect(await syncDeviceDaily(scope, device.key, async () => [])).toEqual(result);
});

it('다른 가구·목적·키 또는 역순과 중복 날짜를 포함한 페이지는 저장하지 않는다', async () => {
  const a = day(1), b = day(2);
  for (const rows of [
    [b, a], [a, a], [a, { ...b, sealed: a.sealed }], [a, { ...b, sealed: { ...b.sealed, keyId: '0'.repeat(64) } }],
  ]) {
    await expect(syncDeviceDaily(scope, device.key, async () => rows)).rejects.toThrow();
  }
  await expect(syncDeviceDaily({ ...scope, householdId: 'other' }, device.key, async () => [a]))
    .rejects.toThrow('DEVICE_PAYLOAD_INVALID');
  expect(stores.closings.size).toBe(0);
});
