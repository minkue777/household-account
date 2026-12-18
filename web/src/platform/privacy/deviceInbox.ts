import { decodeDeviceBase64 } from './deviceKeys';
import { fieldPrefixLength } from './deviceFields';

type InboxPacket = { ephemeral: string; iv: string; ciphertext: string };

function decode(value: string) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(value)) throw new Error();
  return decodeDeviceBase64(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4));
}

async function derivePrivateKey(key: CryptoKey, householdId: string) {
  const info = new TextEncoder().encode(JSON.stringify(['device-inbox-private-v1', householdId]));
  // 가구 키는 deriveKey만 허용합니다. 수신 전용으로 파생한 32바이트만 잠시 내보냅니다.
  const seed = new Uint8Array(await crypto.subtle.exportKey('raw', await crypto.subtle.deriveKey({
    name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info,
  }, key, { name: 'AES-GCM', length: 256 }, true, ['encrypt'])));
  const pkcs8 = new Uint8Array(48);
  try {
    // RFC 8410의 X25519 PrivateKeyInfo 헤더 다음에 원시 개인키가 옵니다.
    pkcs8.set([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20]);
    pkcs8.set(seed, 16);
    return await crypto.subtle.importKey('pkcs8', pkcs8, 'X25519', false, ['deriveBits']);
  } finally {
    seed.fill(0);
    pkcs8.fill(0);
  }
}

async function exchange(key: CryptoKey, peer: Uint8Array<ArrayBuffer>) {
  const publicKey = await crypto.subtle.importKey('raw', peer, 'X25519', false, []);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'X25519', public: publicKey }, key, 256));
}

async function sharedMaterial(key: CryptoKey, peer: Uint8Array<ArrayBuffer>) {
  const shared = await exchange(key, peer);
  try {
    if (!shared.some(byte => byte !== 0)) throw new Error();
    return await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  } finally {
    shared.fill(0);
  }
}

// 일반 조회·압축 원장·기기 편집 모두 같은 필드 형식을 엽니다.
// 같은 결제에 속한 여러 필드는 이 조회 안에서만 한 번의 키 교환을 공유합니다.
export function createHouseholdFieldDecryptor(key: CryptoKey, householdId: string) {
  let privateKey: Promise<CryptoKey> | undefined;
  const exchanges = new Map<string, Promise<CryptoKey>>();
  return async (additionalData: Uint8Array<ArrayBuffer>, prefix: Uint8Array<ArrayBuffer>, body: Uint8Array<ArrayBuffer>) => {
    if (prefix.length !== 16) throw new Error();
    let salt = prefix;
    let material = key;
    if (fieldPrefixLength(prefix) === 48) {
      if (body.length <= 60) throw new Error();
      salt = body.subarray(0, 32);
      body = body.subarray(32);
      const id = String.fromCharCode(...Array.from(salt));
      let pending = exchanges.get(id);
      if (!pending) {
        privateKey ??= derivePrivateKey(key, householdId);
        pending = privateKey.then(secret => sharedMaterial(secret, salt));
        // 원장 한 묶음(400행)을 처리하는 동안 먼저 열린 행의 키가 빠지지 않게 합니다.
        if (exchanges.size >= 512) exchanges.delete(exchanges.keys().next().value!);
        exchanges.set(id, pending);
      }
      material = await pending;
    }
    const fieldKey = await crypto.subtle.deriveKey({
      name: 'HKDF', hash: 'SHA-256', salt, info: additionalData,
    }, material, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
    return new Uint8Array(await crypto.subtle.decrypt({
      name: 'AES-GCM', iv: body.subarray(0, 12), additionalData,
    }, fieldKey, body.subarray(12)));
  };
}

async function openPacket(key: CryptoKey, householdId: string, publicKey: string, messageId: string, packet: InboxPacket) {
  if (typeof messageId !== 'string' || !/^[a-f0-9]{64}$/.test(messageId) || Object.keys(packet).length !== 3
    || !['ephemeral', 'iv', 'ciphertext'].every(name => Object.prototype.hasOwnProperty.call(packet, name))) throw new Error();
  const { ephemeral, iv: encodedIv, ciphertext } = packet;
  if (ephemeral.length !== 43 || encodedIv.length !== 16 || ciphertext.length > 8_000_000) throw new Error();
  const iv = decode(encodedIv);
  const bytes = decode(ciphertext);
  if (bytes.length < 16) throw new Error();
  const additionalData = new TextEncoder().encode(JSON.stringify([
    'device-inbox-v1', householdId, messageId, publicKey, ephemeral,
  ]));
  const material = await sharedMaterial(key, decode(ephemeral));
  const aes = await crypto.subtle.deriveKey({
    name: 'HKDF', hash: 'SHA-256', salt: iv, info: additionalData,
  }, material, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  const clear = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData }, aes, bytes));
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(clear);
  } finally {
    clear.fill(0);
  }
}

/** 개인키는 기기 메모리에서만 사용합니다. 호출자는 원문을 표시하거나 저장하지 않습니다. */
export async function createInboxReceiver(key: CryptoKey, householdId: string) {
  try {
    if (!(key instanceof CryptoKey) || key.type !== 'secret' || key.algorithm.name !== 'HKDF' || key.extractable
      || key.usages.length !== 1 || key.usages[0] !== 'deriveKey' || typeof householdId !== 'string'
      || !householdId.trim() || householdId === '.' || householdId === '..' || /[\/\0]/.test(householdId)) throw new Error();
    const privateKey = await derivePrivateKey(key, householdId);
    const base = new Uint8Array(32);
    base[0] = 9;
    const raw = await exchange(privateKey, base);
    const publicKey = btoa(String.fromCharCode(...Array.from(raw)))
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    return {
      publicKey,
      async open(messageId: string, packet: InboxPacket): Promise<string> {
        try {
          return await openPacket(privateKey, householdId, publicKey, messageId, packet);
        } catch {
          throw new Error('DEVICE_INBOX_PACKET_INVALID');
        }
      },
    };
  } catch (error) {
    if ((error as { name?: string })?.name === 'NotSupportedError') throw new Error('DEVICE_INBOX_UNSUPPORTED');
    throw new Error('DEVICE_INBOX_KEY_INVALID');
  }
}
