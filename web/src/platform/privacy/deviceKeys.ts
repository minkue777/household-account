export interface SealedPayload {
  version: 1;
  keyId: string;
  wrappedKey: string;
  iv: string;
  ciphertext: string;
}

const rsa = { name: 'RSA-OAEP', hash: 'SHA-256' };

export function decodeDeviceBase64(value: unknown) {
  if (typeof value !== 'string') throw new Error('INVALID_BASE64');
  const binary = atob(value);
  if (btoa(binary) !== value) throw new Error('INVALID_BASE64');
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export async function createSessionKey(): Promise<{ key: CryptoKey; keyId: string; publicKey: string }> {
  const pair = await crypto.subtle.generateKey({
    ...rsa, modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]),
  }, false, ['unwrapKey']);
  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', spki));
  return {
    key: pair.privateKey,
    keyId: Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join(''),
    publicKey: btoa(String.fromCharCode(...Array.from(spki))),
  };
}

/** 복호화한 버퍼는 읽기가 끝나면 호출자가 지웁니다. */
export async function openDeviceBytes(
  privateKey: CryptoKey, householdId: string, purpose: string, sealed: SealedPayload,
): Promise<Uint8Array<ArrayBuffer>> {
  try {
    if (sealed.version !== 1 || !/^[a-f0-9]{64}$/.test(sealed.keyId)) throw new Error();
    const iv = decodeDeviceBase64(sealed.iv);
    if (iv.length !== 12) throw new Error();
    const key = await crypto.subtle.unwrapKey(
      'raw', decodeDeviceBase64(sealed.wrappedKey), privateKey, rsa, 'AES-GCM', false, ['decrypt'],
    );
    if ((key.algorithm as AesKeyAlgorithm).length !== 256) throw new Error();
    const additionalData = new TextEncoder().encode(JSON.stringify(['device-payload-v1', householdId, purpose, sealed.keyId]));
    const bytes = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData }, key, decodeDeviceBase64(sealed.ciphertext));
    return new Uint8Array(bytes);
  } catch {
    throw new Error('DEVICE_PAYLOAD_INVALID');
  }
}

export async function openDevicePayload(
  privateKey: CryptoKey, householdId: string, purpose: string, sealed: SealedPayload,
): Promise<unknown> {
  const bytes = await openDeviceBytes(privateKey, householdId, purpose, sealed);
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    // JSON 파싱 오류에 평문 일부가 포함될 수 있습니다.
    throw new Error('DEVICE_PAYLOAD_INVALID');
  } finally {
    bytes.fill(0);
  }
}
