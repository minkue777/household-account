/** @jest-environment node */
import { createSessionKey, openDevicePayload, type SealedPayload } from '@/platform/privacy/deviceKeys';

// Functions 빌드 산출물 대신 배포 코드의 공개키 검증과 암호화를 직접 호출합니다.
type PublicKey = { publicKey: import('node:crypto').KeyObject; keyId: string };
const server = jest.requireActual<{
  parseDevicePublicKey: (value: string) => PublicKey;
  sealDevicePayload: (key: PublicKey, householdId: string, purpose: string, value: unknown) => SealedPayload;
}>('../../../../functions/src/adapters/firebase/privacy/devicePilot');

const household = 'device-fixture';
const purpose = 'snapshot:2026-12-18';
const payload = { values: [1250, null, true], name: '예시' };
let original: Awaited<ReturnType<typeof createSessionKey>>;
let sealed: SealedPayload;

beforeAll(async () => {
  original = await createSessionKey();
  const parsed = server.parseDevicePublicKey(original.publicKey);
  expect(parsed.keyId === original.keyId).toBe(true);
  sealed = server.sealDevicePayload(parsed, household, purpose, payload);
}, 30_000);

it('세션 개인키는 생성 시부터 내보낼 수 없고 서버 응답의 AES 키만 풀 수 있다', async () => {
  const { key } = original;
  expect(key.type).toBe('private');
  expect(key.extractable).toBe(false);
  expect(key.usages).toEqual(['unwrapKey']);
  expect(key.algorithm).toMatchObject({ name: 'RSA-OAEP', modulusLength: 3072, hash: { name: 'SHA-256' } });
  await expect(crypto.subtle.exportKey('jwk', key)).rejects.toThrow();
  const result = await openDevicePayload(key, household, purpose, sealed);
  expect(result).toEqual(payload);
});

it('같은 가구의 새 로그인 세션에서도 이전 세션 응답은 열 수 없고 반대 방향도 거절한다', async () => {
  const next = await createSessionKey();
  expect(next.keyId === original.keyId).toBe(false);
  const response = server.sealDevicePayload(server.parseDevicePublicKey(next.publicKey), household, purpose, payload);
  await expect(openDevicePayload(next.key, household, purpose, response)).resolves.toEqual(payload);
  await expect(openDevicePayload(next.key, household, purpose, sealed)).rejects.toThrow('DEVICE_PAYLOAD_INVALID');
  await expect(openDevicePayload(original.key, household, purpose, response)).rejects.toThrow('DEVICE_PAYLOAD_INVALID');
}, 30_000);

it('가구·용도·키 식별자·키 포장·IV·본문 중 하나라도 바뀌면 열지 않는다', async () => {
  const { key } = original;
  await expect(openDevicePayload(key, 'different', purpose, sealed)).rejects.toThrow('DEVICE_PAYLOAD_INVALID');
  await expect(openDevicePayload(key, household, 'other-purpose', sealed)).rejects.toThrow('DEVICE_PAYLOAD_INVALID');
  for (const field of ['keyId', 'wrappedKey', 'iv', 'ciphertext'] as const) {
    const value = sealed[field];
    const tampered = { ...sealed, [field]: (value[0] === 'a' ? 'b' : 'a') + value.slice(1) };
    await expect(openDevicePayload(key, household, purpose, tampered)).rejects.toThrow('DEVICE_PAYLOAD_INVALID');
  }
});
