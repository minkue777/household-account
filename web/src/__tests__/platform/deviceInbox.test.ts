/** @jest-environment node */
import { createCipheriv, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from 'node:crypto';
import { createInboxReceiver } from '@/platform/privacy/deviceInbox';

const household = '가구-A';
const master = randomBytes(32);
const id = randomBytes(32).toString('hex');
const text = '가상 거래 🔏\n테스트';
const keyFor = (bytes: Buffer = master) => crypto.subtle.importKey('raw', new Uint8Array(bytes), 'HKDF', false, ['deriveKey']);

// 상대가 수신자의 공개키만 갖고 일회성 키로 전송하는 흐름을 Node의 독립 구현으로 재현합니다.
function seal(publicKey: string, body = Buffer.from(text)) {
  const recipient = createPublicKey({
    format: 'der', type: 'spki',
    key: Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), Buffer.from(publicKey, 'base64url')]),
  });
  const sender = generateKeyPairSync('x25519');
  const ephemeral = sender.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url');
  const aad = Buffer.from(JSON.stringify(['device-inbox-v1', household, id, publicKey, ephemeral]));
  const secret = diffieHellman({ privateKey: sender.privateKey, publicKey: recipient });
  const iv = randomBytes(12);
  const aes = Buffer.from(hkdfSync('sha256', secret, iv, aad, 32));
  const cipher = createCipheriv('aes-256-gcm', aes, iv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(body), cipher.final(), cipher.getAuthTag()]);
  return { ephemeral, iv: iv.toString('base64url'), ciphertext: ciphertext.toString('base64url') };
}

it('동일 가구의 기기마다 같은 수신 공개키를 만들고 Node가 봉인한 UTF-8 원문을 읽는다', async () => {
  const key = await keyFor();
  const receiver = await createInboxReceiver(key, household);
  expect(Object.keys(receiver).sort()).toEqual(['open', 'publicKey']);
  expect(receiver.publicKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
  const info = Buffer.from(JSON.stringify(['device-inbox-private-v1', household]));
  const seed = Buffer.from(hkdfSync('sha256', master, Buffer.alloc(32), info, 32));
  const privateKey = createPrivateKey({
    format: 'der', type: 'pkcs8', key: Buffer.concat([Buffer.from('302e020100300506032b656e04220420', 'hex'), seed]),
  });
  const expected = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url');
  expect(receiver.publicKey).toBe(expected);
  const other = await createInboxReceiver(await keyFor(), household);
  expect(other.publicKey).toBe(receiver.publicKey);
  const packet = seal(receiver.publicKey);
  await expect(other.open(id, packet)).resolves.toBe(text);
  await expect(receiver.open(id, seal(receiver.publicKey, Buffer.from('\ufeff' + text)))).resolves.toBe('\ufeff' + text);
  await expect(crypto.subtle.exportKey('raw', key)).rejects.toThrow();
});

it('다른 가구·다른 키·다른 메시지와 변조된 패킷은 거절하며 오류에 입력을 남기지 않는다', async () => {
  const receiver = await createInboxReceiver(await keyFor(), household);
  const otherHome = await createInboxReceiver(await keyFor(), '가구-B');
  const otherKey = await createInboxReceiver(await keyFor(randomBytes(32)), household);
  const packet = seal(receiver.publicKey);
  const bad = new Error('DEVICE_INBOX_PACKET_INVALID');
  await expect(otherHome.open(id, packet)).rejects.toEqual(bad);
  await expect(otherKey.open(id, packet)).rejects.toEqual(bad);
  for (const wrongId of ['0'.repeat(64), 'A'.repeat(64), id.slice(1), id + '0', 'z'.repeat(64)]) {
    await expect(receiver.open(wrongId, packet)).rejects.toEqual(bad);
  }
  const changed = Buffer.from(packet.ciphertext, 'base64url');
  changed[changed.length - 1] ^= 1;
  for (const change of [
    { iv: packet.iv + '=' }, { iv: randomBytes(12).toString('base64url') }, { iv: 'AAA' },
    { ephemeral: Buffer.alloc(32).toString('base64url') }, { ephemeral: 'x'.repeat(42) },
    { ephemeral: seal(receiver.publicKey).ephemeral }, { ciphertext: changed.toString('base64url') },
    { ciphertext: packet.ciphertext + '=' }, { ciphertext: 'AAA' }, { ciphertext: text }, { extra: 'x' },
  ]) await expect(receiver.open(id, { ...packet, ...change })).rejects.toEqual(bad);
  await expect(receiver.open(id, seal(receiver.publicKey, Buffer.from([0xff, 0xff])))).rejects.toEqual(bad);
});

it('잘못된 가구 ID나 파생용이 아닌 키는 거절한다', async () => {
  const key = await keyFor();
  const bad = new Error('DEVICE_INBOX_KEY_INVALID');
  for (const name of ['', ' ', '.', '..', 'bad/id', 'bad\0id']) {
    await expect(createInboxReceiver(key, name)).rejects.toEqual(bad);
  }
  const wrong = await crypto.subtle.importKey('raw', new Uint8Array(master), 'HKDF', false, ['deriveBits']);
  const aes = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  await expect(createInboxReceiver(wrong, household)).rejects.toEqual(bad);
  await expect(createInboxReceiver(aes, household)).rejects.toEqual(bad);
});

it('기기가 X25519를 지원하지 않으면 다른 키로 대체하지 않고 미지원 상태를 알린다', async () => {
  const key = await keyFor();
  const unsupported = jest.spyOn(crypto.subtle, 'importKey')
    .mockRejectedValueOnce(new DOMException('platform details', 'NotSupportedError'));
  try {
    await expect(createInboxReceiver(key, household)).rejects.toEqual(new Error('DEVICE_INBOX_UNSUPPORTED'));
  } finally {
    unsupported.mockRestore();
  }
});
