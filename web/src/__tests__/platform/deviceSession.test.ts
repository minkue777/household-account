/** @jest-environment node */
import {
  clearClientSessionScope, requireClientSessionScope, setClientSessionScope, setClientSessionWriteBlocked,
} from '@/composition/clientSessionScope';
import { visitDevice } from '@/platform/privacy/deviceSession';
import { deviceBindings, prepareDevice, preparingDevice, warmDeviceKey } from '@/platform/privacy/deviceBinding';
import { getMemberProtectionHint, setHomeProtectionHint } from '@/platform/read-model/protectedHome';
import { requestPrivateFields } from '@/platform/read-model/privateFieldRequests';
import { createSessionKey } from '@/platform/privacy/deviceKeys';
import { Platform } from '@/lib/utils/platform';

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
  mockCall.mockReset().mockResolvedValue({ data: { action: 'visit', settled: true } });
  mockQuery.mockReset();
  setClientSessionScope(session);
});
afterEach(() => {
  jest.useRealTimers();
  clearClientSessionScope();
});

it('재방문 인증 300ms와 키 생성 500ms를 순서대로 800ms 기다리지 않고 500ms에 완료한다', async () => {
  jest.useFakeTimers({ now: 0 });
  clearClientSessionScope();
  newSession.mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve(initial), 500)));
  const startup = warmDeviceKey(session);
  await jest.advanceTimersByTimeAsync(300);
  expect(newSession).toHaveBeenCalledTimes(1);
  expect(mockCall).not.toHaveBeenCalled();
  expect(mockQuery).not.toHaveBeenCalled();
  setClientSessionScope(session);
  const scope = requireClientSessionScope();
  prepareDevice(scope, true, startup);
  await jest.advanceTimersByTimeAsync(199);
  expect(deviceBindings.has(scope)).toBe(false);
  await jest.advanceTimersByTimeAsync(1);
  expect(deviceBindings.has(scope)).toBe(true);
  expect(newSession).toHaveBeenCalledTimes(1);
  expect(Date.now()).toBe(500);
});

it.each(['load-error', 'invalid-key', 'no-response'])('iOS 워커 실패(%s) 시 종료하고 내보낼 수 없는 새 키를 직접 만든다', async failure => {
  jest.useFakeTimers();
  const ios = jest.spyOn(Platform, 'isIOS').mockReturnValue(true);
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  const terminate = jest.fn();
  const worker = { terminate, onerror: jest.fn(), onmessage: jest.fn() };
  Object.defineProperty(globalThis, 'Worker', { configurable: true, value: jest.fn(() => worker) });
  try {
    const scope = requireClientSessionScope();
    prepareDevice(scope, true);
    expect(newSession).not.toHaveBeenCalled();
    if (failure === 'load-error') worker.onerror();
    if (failure === 'invalid-key') worker.onmessage({ data: { key: { type: 'private', extractable: true } } });
    await jest.advanceTimersByTimeAsync(failure === 'no-response' ? 5000 : 0);
    await preparingDevice(scope);
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(newSession).toHaveBeenCalledTimes(1);
    expect(deviceBindings.get(scope)?.key.extractable).toBe(false);
    expect(mockQuery).not.toHaveBeenCalled();
  } finally {
    ios.mockRestore();
    if (previous) Object.defineProperty(globalThis, 'Worker', previous);
    else Reflect.deleteProperty(globalThis, 'Worker');
  }
});

it.each(['householdId', 'principalUid', 'memberId'])('인증한 %s가 다르면 미리 준비한 키를 버린다', async field => {
  const startup = warmDeviceKey({ ...session, [field]: 'other' });
  const scope = requireClientSessionScope();
  prepareDevice(scope, true, startup);
  await preparingDevice(scope);
  expect(newSession).toHaveBeenCalledTimes(2);
});

it('키를 준비하는 중 구독을 취소하면 100건의 병렬 요청도 전송하지 않는다', async () => {
  const scope = requireClientSessionScope();
  prepareDevice(scope, true);
  let active = true;
  const request = requestPrivateFields(scope, Array(100).fill(fields[0]), 10_000, () => active);
  active = false;
  await expect(request).rejects.toThrow('SESSION_CHANGED');
  expect(mockQuery).not.toHaveBeenCalled();
});

it('로그인 중 같은 날의 동시·반복 접속은 정기지출만 한 번 정산하고 자산 내역을 요청하지 않는다', async () => {
  const scope = requireClientSessionScope();
  prepareDevice(scope, true);
  prepareDevice(scope, true);
  await Promise.all([visitDevice(scope), visitDevice(scope), preparingDevice(scope)]);
  await visitDevice(scope);
  expect(newSession).toHaveBeenCalledTimes(1);
  expect(deviceBindings.get(scope)?.key.extractable).toBe(false);
  expect(mockCall.mock.calls.map(([data]) => data)).toEqual([
    { action: 'visit', householdId: 'home', memberId: 'member' },
  ]);
  expect(mockQuery).not.toHaveBeenCalled();
  prepareDevice(scope, false);
  expect(deviceBindings.has(scope)).toBe(false);
});

it('서울 날짜가 바뀌거나 같은 회원이 다시 로그인하면 새로 정산한다', async () => {
  jest.useFakeTimers({ now: new Date('2026-12-18T14:59:59Z') });
  const scope = requireClientSessionScope();
  await visitDevice(scope);
  jest.setSystemTime(new Date('2026-12-18T15:00:00Z'));
  await visitDevice(scope);
  await visitDevice(scope);
  expect(mockCall).toHaveBeenCalledTimes(2);
  setClientSessionScope({ ...session, sessionGeneration: 2 });
  await visitDevice(requireClientSessionScope());
  expect(mockCall).toHaveBeenCalledTimes(3);
});

it('통신 실패·미완료 응답 뒤 재접속은 정산을 재시도하고 성공한 날만 기억한다', async () => {
  const scope = requireClientSessionScope();
  mockCall.mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ data: { action: 'visit', settled: false } })
    .mockResolvedValueOnce({ data: { action: 'wrong', settled: true } });
  await expect(visitDevice(scope)).rejects.toThrow('offline');
  await expect(visitDevice(scope)).rejects.toThrow('DEVICE_VISIT_INCOMPLETE');
  await expect(visitDevice(scope)).rejects.toThrow('DEVICE_VISIT_INCOMPLETE');
  await visitDevice(scope);
  await visitDevice(scope);
  expect(mockCall).toHaveBeenCalledTimes(4);
  setClientSessionWriteBlocked(scope, true);
  await expect(visitDevice(scope)).rejects.toThrow('DEVICE_SESSION_CHANGED');
});

it('다른 사용자의 접속 중 이전 사용자 정산 응답이 와도 새 정산을 막지 않는다', async () => {
  const previous = visitDevice(requireClientSessionScope());
  setClientSessionScope({ ...session, principalUid: 'another', memberId: 'other' });
  await expect(previous).rejects.toThrow('DEVICE_SESSION_CHANGED');
  await visitDevice(requireClientSessionScope());
  expect(mockCall).toHaveBeenLastCalledWith({ action: 'visit', householdId: 'home', memberId: 'other' });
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
