/** @jest-environment node */
import { clearClientSessionScope, requireClientSessionScope, setClientSessionScope } from '@/composition/clientSessionScope';
import { visitDevice } from '@/platform/privacy/deviceSession';
import { deviceBindings, prepareDevice, preparingDevice } from '@/platform/privacy/deviceBinding';
import { getMemberProtectionHint, setHomeProtectionHint } from '@/platform/read-model/protectedHome';
import { requestPrivateFields } from '@/platform/read-model/privateFieldRequests';
import { createSessionKey } from '@/platform/privacy/deviceKeys';

const mockCall = jest.fn();
const mockQuery = jest.fn();
jest.mock('firebase/functions', () => ({ httpsCallable: () => mockCall }));
jest.mock('@/platform/functions-api/fidSafeFirebaseFunctions', () => ({ getFidSafeFirebaseFunctions: () => ({}) }));
jest.mock('@/composition/webQueryRuntime', () => ({ getHouseholdQueryClient: () => ({ execute: mockQuery }) }));
jest.mock('@/platform/performance/clientStartupDiagnostics', () => ({ isClientStartupInProgress: () => false }));
jest.mock('@/platform/privacy/deviceKeys', () => ({
  ...jest.requireActual('@/platform/privacy/deviceKeys'), createSessionKey: jest.fn(),
}));
const newSession = jest.mocked(createSessionKey);
const session = { sessionGeneration: 1, principalUid: 'user', householdId: 'home', memberId: 'member', accessMode: 'member' as const };
const fields = [{ path: 'households/home/ledgerTransactions/one', fields: { merchant: Buffer.alloc(50).toString('base64') } }];
let initial: Awaited<ReturnType<typeof createSessionKey>>;
beforeAll(async () => {
  initial = await jest.requireActual('@/platform/privacy/deviceKeys').createSessionKey();
}, 30000);
beforeEach(() => {
  newSession.mockReset().mockResolvedValue(initial);
  mockCall.mockReset().mockImplementation(async (request: { action: string }) => {
    if (request.action === 'page') return { data: { action: 'page', rows: [] } };
    return { data: { action: request.action, settled: true } };
  });
  mockQuery.mockReset();
  setClientSessionScope(session);
});
afterEach(() => clearClientSessionScope());

it('회원 접속 시 등록 절차 없이 세션 하나로 정산하고 마감 조회에만 공개키를 보낸다', async () => {
  const scope = requireClientSessionScope();
  prepareDevice(scope, true);
  prepareDevice(scope, true);
  await Promise.all([visitDevice(scope), visitDevice(scope)]);
  expect(newSession).toHaveBeenCalledTimes(1);
  expect(deviceBindings.get(scope)?.key.extractable).toBe(false);
  expect(mockCall.mock.calls.map(([data]) => data)).toEqual([
    { action: 'visit', householdId: 'home', memberId: 'member' },
    { action: 'page', householdId: 'home', memberId: 'member', after: '', devicePublicKey: initial.publicKey },
  ]);
  prepareDevice(scope, false);
  expect(deviceBindings.has(scope)).toBe(false);
});

it('키 준비와 암호문 읽기를 병행하고 필드 키가 거절돼도 평문을 요청하지 않는다', async () => {
  const scope = requireClientSessionScope();
  setHomeProtectionHint(scope, true);
  prepareDevice(scope, true);
  expect(getMemberProtectionHint(scope)).toBe(false);
  mockQuery.mockRejectedValue({ code: 'HOUSEHOLD_FORBIDDEN' });
  await expect(requestPrivateFields(scope, fields, 100, () => true)).rejects.toMatchObject({ code: 'HOUSEHOLD_FORBIDDEN' });
  expect(mockQuery).toHaveBeenCalledTimes(1);
  expect(mockQuery.mock.calls[0][1]).toEqual({ devicePublicKey: initial.publicKey,
    items: [{ path: fields[0].path, fields: { merchant: Buffer.alloc(16).toString('base64') } }] });
  setClientSessionScope({ ...session, householdId: 'other' });
  expect(deviceBindings.has(requireClientSessionScope())).toBe(false);
});

it('세션 키를 만들지 못해도 다음 요청을 일반 조회로 전환하지 않는다', async () => {
  const scope = requireClientSessionScope();
  newSession.mockRejectedValueOnce(new Error('NO_CRYPTO'));
  prepareDevice(scope, true);
  await expect(preparingDevice(scope)).rejects.toThrow('NO_CRYPTO');
  await expect(requestPrivateFields(scope, fields, 100, () => true)).rejects.toThrow('NO_CRYPTO');
  expect(mockQuery).not.toHaveBeenCalled();
});

it('이전 가구의 지연된 기기 준비가 끝나도 새 세션에 키를 적용하지 않는다', async () => {
  const scope = requireClientSessionScope();
  prepareDevice(scope, true);
  setClientSessionScope({ ...session, householdId: 'elsewhere' });
  await preparingDevice(scope);
  expect(deviceBindings.has(scope)).toBe(false);
  expect(deviceBindings.has(requireClientSessionScope())).toBe(false);
  await expect(visitDevice(scope)).rejects.toThrow('DEVICE_SESSION_CHANGED');
  expect(mockCall).not.toHaveBeenCalled();
});

it('대상 외 가구와 관리자 조회는 기기 전용 작업을 실행하지 않는다', async () => {
  const scope = requireClientSessionScope();
  setHomeProtectionHint(scope, true);
  prepareDevice(scope, undefined);
  expect(getMemberProtectionHint(scope)).toBe(true);
  mockQuery.mockResolvedValue({ items: [{ merchant: '상점' }] });
  await expect(requestPrivateFields(scope, fields, 100, () => true)).resolves.toEqual({ items: [{ merchant: '상점' }] });
  expect(mockQuery.mock.calls[0][1]).toEqual({ items: fields });
  setClientSessionScope({ ...session, accessMode: 'administrator-readonly' });
  const admin = requireClientSessionScope();
  prepareDevice(admin, true);
  expect(preparingDevice(admin)).toBeUndefined();
  await expect(visitDevice(admin)).rejects.toThrow('DEVICE_SESSION_CHANGED');
  expect(mockCall).not.toHaveBeenCalled();
  expect(newSession).not.toHaveBeenCalled();
});
