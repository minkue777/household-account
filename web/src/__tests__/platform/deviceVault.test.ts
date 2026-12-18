/** @jest-environment node */
import {
  requireClientSessionScope, setClientSessionScope, setClientSessionWriteBlocked, type ClientSessionScope,
} from '@/composition/clientSessionScope';
import { createSessionKey, type SealedPayload } from '@/platform/privacy/deviceKeys';
import { syncDeviceDaily } from '@/platform/privacy/deviceVault';

jest.mock('@/platform/functions-api/fidSafeFirebaseFunctions', () => ({}));

const { sealDevicePayload } = jest.requireActual<{
  sealDevicePayload(key: { keyId: string; publicKey: string }, household: string, purpose: string, value: unknown): SealedPayload;
}>('../../../../functions/src/adapters/firebase/privacy/devicePilot');

type SessionKey = Awaited<ReturnType<typeof createSessionKey>>;
const progress = new Map<string, string>();
let device: SessionKey;
let renewed: SessionKey;
let scope: ClientSessionScope;

function login(changes: Partial<ClientSessionScope> = {}) {
  setClientSessionScope({
    householdId: 'home', principalUid: 'user', memberId: 'member', accessMode: 'member', sessionGeneration: 1, ...changes,
  });
  return requireClientSessionScope();
}

beforeAll(async () => {
  [device, renewed] = await Promise.all([createSessionKey(), createSessionKey()]);
}, 30_000);

beforeEach(() => {
  progress.clear();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (id: string) => progress.get(id) ?? null,
    setItem: (id: string, value: string) => progress.set(id, value),
  } });
  scope = login();
});

function day(n: number, recipient = device, withHistory = n >= 10) {
  const localDate = '2026-12-' + String(n).padStart(2, '0');
  const { publicKey, keyId } = recipient;
  const sealed = sealDevicePayload({ publicKey, keyId }, 'home', 'asset-closing:' + localDate, {
    localDate, calculatedAt: localDate + 'T14:55:00.000Z', sourceCheckpoint: 'scheduled-' + n,
    typeKeys: withHistory ? ['savings', 'bond'] : ['savings'],
    ownerDisplayNames: withHistory ? { household: '가구', 'profile:old': '과거 명의' } : { household: '가구' },
    assets: [{ assetId: 'asset', type: 'savings', currentBalance: n * 1000,
      ownerRef: { kind: 'household' }, lifecycleState: 'active', aggregateVersion: n }],
  });
  return { localDate, sealed };
}

it('기기에는 진행 날짜만 남고 가구·사용자·가구원 중 하나라도 다르면 처음부터 조회한다', async () => {
  await syncDeviceDaily(scope, device, async () => [day(1)]);
  expect(Array.from(progress.values())).toEqual(['2026-12-01']);
  for (const changed of [{ householdId: 'other' }, { principalUid: 'other' }, { memberId: 'other' }]) {
    const fetchPage = jest.fn(async (_after: string) => []);
    expect(await syncDeviceDaily(login(changed), renewed, fetchPage)).toBeUndefined();
    expect(fetchPage.mock.calls).toEqual([['']]);
  }
  const unsafe = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  await expect(syncDeviceDaily(login(), { key: unsafe, keyId: device.keyId }, async () => []))
    .rejects.toThrow('DEVICE_VAULT_KEY_INVALID');
});

it('접속이 끊긴 뒤 새 세션에서 마지막 완료일을 다시 열어 사라진 자산 유형·명의와 이후 마감을 복원한다', async () => {
  await expect(syncDeviceDaily(scope, device, async after => {
    if (after) throw new Error('network');
    return Array.from({ length: 10 }, (_, index) => day(index + 1));
  })).rejects.toThrow('network');
  expect(Array.from(progress.values())).toEqual(['2026-12-10']);
  const fetchPage = jest.fn(async (_after: string) => [day(10, renewed), day(11, renewed, false), day(12, renewed, false)]);
  const result = await syncDeviceDaily(login({ sessionGeneration: 2 }), renewed, fetchPage);
  expect(fetchPage.mock.calls).toEqual([['2026-12-09']]);
  expect(result).toMatchObject({ total: 12000, byOwnerRefKey: { 'profile:old': 0 }, byType: { bond: 0 } });
  expect(Array.from(progress.values())).toEqual(['2026-12-12']);
});

it('10개씩 여러 페이지를 끝까지 처리하며 마지막 날만 다시 조회해도 당일 잔액을 얻는다', async () => {
  const rows = Array.from({ length: 23 }, (_, index) => day(index + 1));
  const server = jest.fn(async (after: string) => rows.filter(row => row.localDate > after).slice(0, 10));
  const first = await syncDeviceDaily(scope, device, server);
  expect(first?.total).toBe(23000);
  expect(await syncDeviceDaily(scope, device, server)).toEqual(first);
  expect(server.mock.calls).toEqual([[''], ['2026-12-10'], ['2026-12-20'], ['2026-12-22']]);
});

it('다른 가구·목적·키 또는 역순과 중복을 포함한 페이지는 진행일을 저장하지 않는다', async () => {
  const a = day(1), b = day(2);
  for (const rows of [
    [b, a], [a, a], [a, { ...b, sealed: a.sealed }], [a, day(2, renewed)],
    [a, { ...b, sealed: { ...b.sealed, keyId: '0'.repeat(64) } }],
    Array.from({ length: 11 }, (_, index) => day(index + 1)),
  ]) {
    await expect(syncDeviceDaily(scope, device, async () => rows)).rejects.toThrow();
  }
  await expect(syncDeviceDaily(login({ householdId: 'other' }), device, async () => [a]))
    .rejects.toThrow('DEVICE_PAYLOAD_INVALID');
  expect(progress.size).toBe(0);
});

it('빠진 일자나 복호화 실패를 건너뛰지 않고 서버가 채운 뒤 누락 전 마감부터 재개한다', async () => {
  await syncDeviceDaily(scope, device, async () => [day(1), day(2)]);
  const withGap = await syncDeviceDaily(scope, device, async () => [day(2), day(4)]);
  expect(withGap?.total).toBe(4000);
  expect(Array.from(progress.values())).toEqual(['2026-12-02']);
  await expect(syncDeviceDaily(scope, device, async () => [day(2), day(3), day(4, renewed)])).rejects.toThrow();
  expect(Array.from(progress.values())).toEqual(['2026-12-02']);
  const repaired = jest.fn(async (_after: string) => [day(2), day(3), day(4)]);
  expect((await syncDeviceDaily(scope, device, repaired))?.total).toBe(4000);
  expect(repaired.mock.calls).toEqual([['2026-12-01']]);
  expect(Array.from(progress.values())).toEqual(['2026-12-04']);
});

it('진행일이 손상되거나 로컬 저장소가 차단돼도 원본을 다시 읽어 마감한다', async () => {
  await syncDeviceDaily(scope, device, async () => [day(1)]);
  const [id] = Array.from(progress.keys());
  const server = jest.fn(async (after: string) => after ? [] : [day(1)]);
  progress.set(id, '2026-02-31');
  await syncDeviceDaily(scope, device, server);
  progress.set(id, '2026-12-25');
  await syncDeviceDaily(scope, device, server);
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get: () => { throw new Error('blocked'); } });
  expect((await syncDeviceDaily(scope, device, server))?.total).toBe(1000);
  expect(server.mock.calls).toEqual([[''], ['2026-12-24'], [''], ['']]);
});

it('응답 대기 중 계정이 바뀌거나 권한 재확인 상태가 되면 진행일과 결과를 남기지 않는다', async () => {
  await expect(syncDeviceDaily(scope, device, async () => {
    setClientSessionWriteBlocked(scope, true);
    return [day(1)];
  })).rejects.toThrow('DEVICE_SESSION_CHANGED');
  const next = login();
  await expect(syncDeviceDaily(next, device, async () => {
    login({ principalUid: 'other' });
    return [day(1)];
  })).rejects.toThrow('DEVICE_SESSION_CHANGED');
  expect(progress.size).toBe(0);
});
