/** @jest-environment node */
import { clearClientSessionScope, requireClientSessionScope, setClientSessionScope } from '@/composition/clientSessionScope';
import { applyDeviceCapture, settleDeviceInbox } from '@/platform/functions-api/devicePrivacy';

const mockCall = jest.fn();
const mockActiveKey = jest.fn();
jest.mock('firebase/functions', () => ({ httpsCallable: () => mockCall }));
jest.mock('@/platform/functions-api/fidSafeFirebaseFunctions', () => ({ getFidSafeFirebaseFunctions: () => ({}) }));
jest.mock('@/platform/privacy/recoverySession', () => ({ activeRecoveryKey: () => mockActiveKey() }));
jest.mock('@/platform/read-model/firestoreReadModel', () => ({
  db: {}, doc: jest.fn(), onDocumentSnapshot: () => jest.fn(),
}));

const identity = { householdId: 'home', memberId: 'member' };
beforeEach(async () => {
  setClientSessionScope({ ...identity, principalUid: 'user', sessionGeneration: 1, accessMode: 'member' });
  const key = await crypto.subtle.importKey('raw', new Uint8Array(32), 'HKDF', false, ['deriveKey']);
  mockActiveKey.mockResolvedValue(key);
  mockCall.mockImplementation(async ({ action }) => ({ data: { action, applied: true, settled: true } }));
});
afterEach(() => {
  clearClientSessionScope();
  jest.restoreAllMocks();
});

it('기기 공개키를 만들 수 있으면 정산 요청에만 공개키 결제 지원을 알린다', async () => {
  const scope = requireClientSessionScope();
  await expect(settleDeviceInbox(scope)).resolves.toBe(true);
  expect(mockCall).toHaveBeenLastCalledWith({
    ...identity, action: 'settle', captureFieldVersion: 1,
    deviceOperation: { memberId: identity.memberId, session: expect.stringMatching(/^[0-9a-f]{64}$/) },
  });
  await applyDeviceCapture(scope, '1'.repeat(64), '{}');
  expect(mockCall).toHaveBeenLastCalledWith({
    ...identity, action: 'apply', messageId: '1'.repeat(64), body: '{}', deviceOperation: expect.any(Object),
  });
});

it('X25519 미지원 기기는 기존 정산을 유지하고 새 결제 형식을 요청하지 않는다', async () => {
  jest.spyOn(crypto.subtle, 'importKey').mockRejectedValueOnce(new DOMException('unsupported', 'NotSupportedError'));
  await expect(settleDeviceInbox(requireClientSessionScope())).resolves.toBe(true);
  expect(mockCall).toHaveBeenLastCalledWith({ ...identity, action: 'settle', deviceOperation: expect.any(Object) });
});
