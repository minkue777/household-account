import { createCipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from "node:crypto";
import type { CaptureSubmissionCommand } from "../../../contexts/payment-capture/android-payment-ingestion/public";

export function isDeviceOnlyHousehold(householdId: string): boolean {
  return !!householdId && householdId === process.env.DEVICE_ONLY_HOUSEHOLD_ID;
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
