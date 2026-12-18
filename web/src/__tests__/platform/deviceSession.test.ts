/** @jest-environment node */
import { clearClientSessionScope, requireClientSessionScope, setClientSessionScope } from '@/composition/clientSessionScope';
import { createDeviceKey, type DeviceBackup } from '@/platform/privacy/deviceKeys';
import { activeDeviceKey, connectDevice, visitDevice } from '@/platform/privacy/deviceSession';
import { prepareDevice, preparingDevice } from '@/platform/privacy/deviceBinding';
import { getMemberProtectionHint, setHomeProtectionHint } from '@/platform/read-model/protectedHome';
import { requestPrivateFields } from '@/platform/read-model/privateFieldRequests';

const mockCall = jest.fn();
const mockQuery = jest.fn();
let mockKey: CryptoKey | undefined;
jest.mock('firebase/functions', () => ({ httpsCallable: () => mockCall }));
jest.mock('@/platform/functions-api/fidSafeFirebaseFunctions', () => ({ getFidSafeFirebaseFunctions: () => ({}) }));
jest.mock('@/composition/webQueryRuntime', () => ({ getHouseholdQueryClient: () => ({ execute: mockQuery }) }));
jest.mock('@/platform/performance/clientStartupDiagnostics', () => ({ isClientStartupInProgress: () => false }));
jest.mock('@/platform/privacy/deviceVault', () => ({
  readDeviceKey: async () => mockKey,
  saveDeviceKey: async (_: unknown, key: CryptoKey) => { mockKey = structuredClone(key); },
  syncDeviceDaily: async (_: unknown, _key: CryptoKey, fetchPage: (after: string) => Promise<unknown>) => {
    await fetchPage('');
    return { localDate: '2026-12-18' };
  },
}));

const session = { sessionGeneration: 1, principalUid: 'user', householdId: 'home', memberId: 'member', accessMode: 'member' as const };
let initial: Awaited<ReturnType<typeof createDeviceKey>>;
beforeAll(async () => { initial = await createDeviceKey('home'); }, 30000);
beforeEach(() => {
  mockKey = undefined;
  mockCall.mockReset().mockImplementation(async (request: { action: string; backup?: DeviceBackup }) => {
    if (request.action === 'page') return { data: { action: 'page', rows: [] } };
    return { data: { action: request.action, keyId: initial.backup.keyId, settled: true } };
  });
  mockQuery.mockReset();
  setClientSessionScope(session);
});
afterEach(() => clearClientSessionScope());

it('등록 전에 복구 코드 확인을 강제하고 기기 키·코드는 요청에서 제외한다', async () => {
  const scope = requireClientSessionScope();
  await expect(connectDevice(scope, initial.backup, '오입력', true)).rejects.toThrow('DEVICE_RECOVERY_FAILED');
  expect(mockCall).not.toHaveBeenCalled();
  await connectDevice(scope, initial.backup, initial.code, true);
  expect(mockCall.mock.calls[0][0]).toEqual({ action: 'enroll', backup: initial.backup, householdId: 'home', memberId: 'member' });
  expect(JSON.stringify(mockCall.mock.calls).includes(initial.code)).toBe(false);
  expect(activeDeviceKey(scope)?.key.extractable).toBe(false);
  expect(await Promise.all([visitDevice(scope), visitDevice(scope)])).toEqual([
    { localDate: '2026-12-18' }, { localDate: '2026-12-18' },
  ]);
  expect(mockCall.mock.calls.map(([data]) => data.action)).toEqual(['enroll', 'visit', 'page']);
});

it('재접속한 기기는 최초 읽기부터 암호문을 사용하고 필드 키 거절 시 서버 평문 조회를 시도하지 않는다', async () => {
  const scope = requireClientSessionScope();
  setHomeProtectionHint(scope, true);
  mockKey = initial.key;
  prepareDevice(scope, initial.backup.keyId);
  expect(await getMemberProtectionHint(scope)).toBe(false);
  const fields = [{ path: 'households/home/ledgerTransactions/one', fields: { merchant: Buffer.alloc(50).toString('base64') } }];
  mockQuery.mockRejectedValue({ code: 'HOUSEHOLD_FORBIDDEN' });
  await expect(requestPrivateFields(scope, fields, 100, () => true)).rejects.toMatchObject({ code: 'HOUSEHOLD_FORBIDDEN' });
  expect(mockQuery).toHaveBeenCalledTimes(1);
  expect(mockQuery.mock.calls[0][1]).toEqual({ deviceKeyId: initial.backup.keyId,
    items: [{ path: fields[0].path, fields: { merchant: Buffer.alloc(16).toString('base64') } }] });
  setClientSessionScope({ ...session, householdId: 'other' });
  expect(activeDeviceKey(requireClientSessionScope())).toBeUndefined();
});

it('이전 가구의 지연된 기기 준비가 끝나도 새 세션에 키를 적용하지 않는다', async () => {
  const scope = requireClientSessionScope();
  mockKey = initial.key;
  prepareDevice(scope, initial.backup.keyId);
  setClientSessionScope({ ...session, householdId: 'elsewhere' });
  await preparingDevice(scope);
  expect(activeDeviceKey(scope)).toBeUndefined();
  expect(activeDeviceKey(requireClientSessionScope())).toBeUndefined();
  await expect(visitDevice(scope)).rejects.toThrow('DEVICE_SESSION_CHANGED');
  expect(mockCall).not.toHaveBeenCalled();
});

it('기기를 등록하지 않은 가구와 관리자 조회는 기기 전용 작업을 실행하지 않는다', async () => {
  const scope = requireClientSessionScope();
  setHomeProtectionHint(scope, true);
  prepareDevice(scope, null);
  expect(getMemberProtectionHint(scope)).toBe(true);
  setClientSessionScope({ ...session, accessMode: 'administrator-readonly' });
  const admin = requireClientSessionScope();
  prepareDevice(admin, initial.backup.keyId);
  expect(preparingDevice(admin)).toBeUndefined();
  await expect(visitDevice(admin)).rejects.toThrow('DEVICE_SESSION_CHANGED');
  expect(mockCall).not.toHaveBeenCalled();
});
