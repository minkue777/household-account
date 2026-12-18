export interface DeviceBackup {
  publicKey: string;
  keyId: string;
  recovery: { iv: string; ciphertext: string };
}

export interface SealedPayload {
  version: 1;
  keyId: string;
  wrappedKey: string;
  iv: string;
  ciphertext: string;
}

const rsa = { name: 'RSA-OAEP', hash: 'SHA-256' };

function base64(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...Array.from(bytes)));
}

function decode(value: string) {
  const binary = atob(value);
  if (btoa(binary) !== value) throw new Error('INVALID_BASE64');
  return Uint8Array.from(binary, c => c.charCodeAt(0));
}

function gcm(iv: Uint8Array<ArrayBuffer>, context: string[]) {
  if (iv.length !== 12) throw new Error('INVALID_IV');
  return { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(JSON.stringify(context)) };
}

async function fingerprint(spki: Uint8Array<ArrayBuffer>) {
  const digest = await crypto.subtle.digest('SHA-256', spki);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

function restoreKey(backup: DeviceBackup, householdId: string, recoveryKey: CryptoKey) {
  return crypto.subtle.unwrapKey(
    'pkcs8', decode(backup.recovery.ciphertext), recoveryKey,
    gcm(decode(backup.recovery.iv), ['device-recovery-v1', householdId, backup.keyId]),
    rsa, false, ['decrypt', 'unwrapKey'],
  );
}

export async function createDeviceKey(householdId: string): Promise<{ backup: DeviceBackup; code: string; key: CryptoKey }> {
  const pair = await crypto.subtle.generateKey({
    ...rsa, modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]),
  }, true, ['encrypt', 'decrypt']);
  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey));
  const keyId = await fingerprint(spki);
  const secret = crypto.getRandomValues(new Uint8Array(32));
  try {
    const recoveryKey = await crypto.subtle.importKey('raw', secret, 'AES-GCM', false, ['wrapKey', 'unwrapKey']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    // 백업 생성에만 추출 가능한 임시 키를 씁니다. PKCS#8 평문을 JS에 꺼내지 않습니다.
    const wrapped = await crypto.subtle.wrapKey('pkcs8', pair.privateKey, recoveryKey,
      gcm(iv, ['device-recovery-v1', householdId, keyId]));
    const backup = {
      publicKey: base64(spki), keyId,
      recovery: { iv: base64(iv), ciphertext: base64(new Uint8Array(wrapped)) },
    };
    const key = await restoreKey(backup, householdId, recoveryKey);
    const code = base64(secret).replace(/\+/g, '-').replace(/\//g, '_').replace(/=$/, '');
    return { backup, code, key };
  } finally {
    secret.fill(0);
  }
}

export async function recoverDeviceKey(householdId: string, backup: DeviceBackup, code: string): Promise<CryptoKey> {
  try {
    if (!/^[\w-]{43}$/.test(code)) throw new Error();
    const spki = decode(backup.publicKey);
    if (await fingerprint(spki) !== backup.keyId) throw new Error();
    const publicKey = await crypto.subtle.importKey('spki', spki, rsa, false, ['encrypt']);
    const { modulusLength, publicExponent } = publicKey.algorithm as RsaHashedKeyAlgorithm;
    if (modulusLength !== 3072 || publicExponent.join() !== '1,0,1') throw new Error();
    const secret = decode(code.replace(/-/g, '+').replace(/_/g, '/') + '=');
    const recoveryKey = await crypto.subtle.importKey('raw', secret, 'AES-GCM', false, ['unwrapKey'])
      .finally(() => secret.fill(0));
    const key = await restoreKey(backup, householdId, recoveryKey);
    // 백업의 공개키와 비추출 개인키가 실제로 같은 쌍인지 확인합니다.
    const challenge = crypto.getRandomValues(new Uint8Array(32));
    const sealed = await crypto.subtle.encrypt(rsa, publicKey, challenge);
    const opened = new Uint8Array(await crypto.subtle.decrypt(rsa, key, sealed));
    if (opened.length !== challenge.length || !challenge.every((byte, i) => opened[i] === byte)) throw new Error();
    return key;
  } catch {
    throw new Error('DEVICE_RECOVERY_FAILED');
  }
}

export async function openDevicePayload(
  privateKey: CryptoKey, householdId: string, purpose: string, sealed: SealedPayload,
): Promise<unknown> {
  try {
    if (sealed.version !== 1 || !/^[a-f0-9]{64}$/.test(sealed.keyId)) throw new Error();
    const key = await crypto.subtle.unwrapKey(
      'raw', decode(sealed.wrappedKey), privateKey, rsa, 'AES-GCM', false, ['decrypt'],
    );
    if ((key.algorithm as AesKeyAlgorithm).length !== 256) throw new Error();
    const parameters = gcm(decode(sealed.iv), ['device-payload-v1', householdId, purpose, sealed.keyId]);
    const bytes = await crypto.subtle.decrypt(parameters, key, decode(sealed.ciphertext));
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    // JSON 파싱 오류에 평문 일부가 포함될 수 있습니다.
    throw new Error('DEVICE_PAYLOAD_INVALID');
  }
}
