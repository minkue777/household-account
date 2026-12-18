/** @jest-environment node */
import { createDeviceKey, openDevicePayload, recoverDeviceKey, type DeviceBackup, type SealedPayload } from '@/platform/privacy/deviceKeys';

// Functions 빌드 산출물 대신 배포 코드의 공개키 검증과 암호화를 직접 호출합니다.
type PublicKey = Pick<DeviceBackup, 'publicKey' | 'keyId'>;
const server = jest.requireActual<{
  parseDevicePublicKey: (value: string) => PublicKey;
  sealDevicePayload: (key: PublicKey, householdId: string, purpose: string, value: unknown) => SealedPayload;
}>('../../../../functions/src/adapters/firebase/privacy/devicePilot');

const household = 'device-fixture';
const purpose = 'snapshot:2026-12-18';
const payload = { values: [1250, null, true], name: '예시' };
let original: Awaited<ReturnType<typeof createDeviceKey>>;
let sealed: SealedPayload;

function corrupt(value: string) {
  return (value[0] === 'A' ? 'B' : 'A') + value.slice(1);
}

beforeAll(async () => {
  original = await createDeviceKey(household);
  const parsed = server.parseDevicePublicKey(original.backup.publicKey);
  expect(parsed.keyId === original.backup.keyId).toBe(true);
  sealed = server.sealDevicePayload(parsed, household, purpose, payload);
}, 30_000);

it('발급 기기와 복구 기기만 서버 암호문을 열고 반환된 개인키는 내보낼 수 없다', async () => {
  const { backup, code, key } = original;
  expect(/^[A-Za-z0-9_-]{43}$/.test(code)).toBe(true);
  expect(JSON.stringify(backup).includes(code)).toBe(false);
  const recovered = await recoverDeviceKey(household, backup, code);
  for (const device of [key, recovered]) {
    expect(device.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('pkcs8', device)).rejects.toThrow();
    const result = await openDevicePayload(device, household, purpose, sealed);
    expect(JSON.stringify(result) === JSON.stringify(payload)).toBe(true);
  }
});

it('다른 가구, 잘못된 복구코드, 훼손된 복구본은 거절한다', async () => {
  const { backup, code } = original;
  const broken = { ...backup, recovery: { ...backup.recovery, ciphertext: corrupt(backup.recovery.ciphertext) } };
  await expect(recoverDeviceKey('different', backup, code)).rejects.toThrow('DEVICE_RECOVERY_FAILED');
  await expect(recoverDeviceKey(household, backup, corrupt(code))).rejects.toThrow('DEVICE_RECOVERY_FAILED');
  await expect(recoverDeviceKey(household, backup, code + '=')).rejects.toThrow('DEVICE_RECOVERY_FAILED');
  await expect(recoverDeviceKey(household, broken, code)).rejects.toThrow('DEVICE_RECOVERY_FAILED');
  await expect(recoverDeviceKey(household, { ...backup, publicKey: corrupt(backup.publicKey) }, code))
    .rejects.toThrow('DEVICE_RECOVERY_FAILED');
});

it('암호화가 정상이어도 공개키와 짝이 다른 복구 개인키를 거절한다', async () => {
  const { backup } = original;
  const other = await crypto.subtle.generateKey({
    name: 'RSA-OAEP', hash: 'SHA-256', publicExponent: new Uint8Array([1, 0, 1]), modulusLength: 3072,
  }, true, ['encrypt', 'decrypt']);
  const secret = crypto.getRandomValues(new Uint8Array(32));
  const wrappingKey = await crypto.subtle.importKey('raw', secret, 'AES-GCM', false, ['wrapKey']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const wrapped = await crypto.subtle.wrapKey('pkcs8', other.privateKey, wrappingKey, {
    name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(JSON.stringify(['device-recovery-v1', household, backup.keyId])),
  });
  const recovery = { iv: Buffer.from(iv).toString('base64'), ciphertext: Buffer.from(wrapped).toString('base64') };
  await expect(recoverDeviceKey(household, { ...backup, recovery }, Buffer.from(secret).toString('base64url')))
    .rejects.toThrow('DEVICE_RECOVERY_FAILED');
}, 30_000);

it('가구·용도·키 식별자·키 포장·IV·본문 중 하나라도 바뀌면 열지 않는다', async () => {
  const { key } = original;
  await expect(openDevicePayload(key, 'different', purpose, sealed)).rejects.toThrow('DEVICE_PAYLOAD_INVALID');
  await expect(openDevicePayload(key, household, 'other-purpose', sealed)).rejects.toThrow('DEVICE_PAYLOAD_INVALID');
  for (const field of ['keyId', 'wrappedKey', 'iv', 'ciphertext'] as const) {
    const tampered = { ...sealed, [field]: corrupt(sealed[field]) };
    await expect(openDevicePayload(key, household, purpose, tampered)).rejects.toThrow('DEVICE_PAYLOAD_INVALID');
  }
});
