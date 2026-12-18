import { AsyncLocalStorage } from "node:async_hooks";
import type { Firestore } from "firebase-admin/firestore";
import { createCipheriv, createHash, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from "node:crypto";
import type { CaptureSubmissionCommand } from "../../../contexts/payment-capture/android-payment-ingestion/public";

// 운영자가 지정한 한 계정의 인증된 요청에만 적용합니다. 기본값과 예약 작업은 기기 전용입니다.
const kmsRequest = new AsyncLocalStorage<{ householdId: string; active: boolean; verified?: Promise<void> }>();

export function isKmsAccount(householdId: string, uid: string, memberId: string): boolean {
  const expected = process.env.DEVICE_KMS_ACCOUNT_HASH;
  if (!expected || !householdId || householdId !== process.env.DEVICE_ONLY_HOUSEHOLD_ID || !uid || !memberId) return false;
  return createHash("sha256").update(JSON.stringify([householdId, uid, memberId])).digest("hex") === expected;
}

// 클라이언트가 보낸 회원 번호가 아니라 권한 검사에서 확정한 가구원만 받습니다.
export async function runWithKmsAccount<T>(
  householdId: string | undefined, uid: string, memberId: string | undefined, execute: () => Promise<T>,
): Promise<T> {
  if (!householdId || !memberId || !isKmsAccount(householdId, uid, memberId)) {
    return kmsRequest.getStore() ? kmsRequest.exit(execute) : execute();
  }
  const scope = { householdId, active: true };
  try { return await kmsRequest.run(scope, execute); }
  finally { scope.active = false; }
}

export function isDeviceOnlyHousehold(householdId: string): boolean {
  return !!householdId && householdId === process.env.DEVICE_ONLY_HOUSEHOLD_ID;
}

export function isKmsAccountRequest(householdId: string): boolean {
  const request = kmsRequest.getStore();
  return request?.active === true && request.householdId === householdId;
}

export function usesDeviceKey(householdId: string): boolean {
  return isDeviceOnlyHousehold(householdId) && !isKmsAccountRequest(householdId);
}

// 캐시된 가구 키를 사용하기 전에도 수신함에 등록한 예외와 일치하는지 요청마다 확인합니다.
export async function verifyKmsAccountRequest(db: Firestore, householdId: string) {
  const scope = kmsRequest.getStore();
  if (!scope?.active || scope.householdId !== householdId) throw new Error("PRIVATE_DEVICE_KEY_REQUIRED");
  scope.verified ??= db.doc("operations/devicePrivacyPilot").get().then(snapshot => {
    const policy = snapshot.data();
    if (policy?.version !== 1 || policy.householdId !== householdId || policy.inboxReady !== true ||
        !policy.inboxKmsAccountHash || policy.inboxKmsAccountHash !== process.env.DEVICE_KMS_ACCOUNT_HASH) {
      throw new Error("PRIVATE_DEVICE_KEY_REQUIRED");
    }
  });
  await scope.verified;
  if (!scope.active) throw new Error("PRIVATE_DEVICE_KEY_REQUIRED");
}

export function sealInboxMessage(
  publicKey: string, householdId: string, messageId: string, command: CaptureSubmissionCommand,
) {
  if (command.actor.householdId !== householdId) throw new Error("DEVICE_INBOX_INVALID");
  return seal(publicKey, householdId, messageId, JSON.stringify(command));
}

export function probeInbox(publicKey: string, householdId: string) {
  const messageId = randomBytes(32).toString("hex");
  const payload = JSON.stringify(["device-check-v1", householdId, messageId]);
  return { messageId, ...seal(publicKey, householdId, messageId, payload) };
}

export function seal(publicKey: string, householdId: string, messageId: string, payload: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(publicKey) || Buffer.from(publicKey, "base64url").toString("base64url") !== publicKey ||
      !/^[a-f0-9]{64}$/.test(messageId) || !householdId) {
    throw new Error("DEVICE_INBOX_INVALID");
  }
  const receiver = createPublicKey({ key: { kty: "OKP", crv: "X25519", x: publicKey }, format: "jwk" });
  const pair = generateKeyPairSync("x25519");
  const ephemeral = pair.publicKey.export({ format: "jwk" }).x!;
  const iv = randomBytes(12);
  const aad = Buffer.from(JSON.stringify(["device-inbox-v1", householdId, messageId, publicKey, ephemeral]));
  const secret = diffieHellman({ privateKey: pair.privateKey, publicKey: receiver });
  const key = Buffer.from(hkdfSync("sha256", secret, iv, aad, 32));
  try {
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(aad);
    const encrypted = Buffer.concat([cipher.update(payload, "utf8"), cipher.final(), cipher.getAuthTag()]);
    return { packet: { ephemeral, iv: iv.toString("base64url"), ciphertext: encrypted.toString("base64url") } };
  } finally {
    key.fill(0);
    secret.fill(0);
  }
}
