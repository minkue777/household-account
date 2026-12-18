import { constants, createCipheriv, createHash, createPublicKey, publicEncrypt, randomBytes, type KeyObject } from "node:crypto";
import type { DocumentData, Firestore } from "firebase-admin/firestore";

export interface DevicePilotKey {
  readonly publicKey: KeyObject;
  readonly keyId: string;
}

// 운영 설정의 단일 ID와 대상 가구의 명시적 참여 표시가 모두 필요합니다.
// 같은 이름의 가구, 새 보호 가구, 논리 삭제 가구는 자동으로 포함하지 않습니다.
export function matchesDevicePilot(id: string, configuration?: DocumentData, house?: DocumentData) {
  return configuration?.version === 1 && configuration.householdId === id &&
    house?.devicePilot === true && house.encryptionVersion === 1 &&
    (house.lifecycleState ?? "active") === "active" && house.deletedAt == null;
}

export async function isDevicePilot(db: Firestore, id: string) {
  const [configuration, house] = await db.getAll(db.doc("operations/devicePrivacyPilot"),
    db.collection("households").doc(id));
  return matchesDevicePilot(id, configuration.data(), house.data());
}

export function parseDevicePublicKey(value: unknown): DevicePilotKey {
  if (typeof value !== "string" || value.length > 640) throw new Error("DEVICE_PUBLIC_KEY_INVALID");
  const der = Buffer.from(value, "base64");
  const key = createPublicKey({ key: der, format: "der", type: "spki" });
  if (key.asymmetricKeyType !== "rsa" || key.asymmetricKeyDetails?.modulusLength !== 3072 ||
      String(key.asymmetricKeyDetails.publicExponent) !== "65537" ||
      key.export({ format: "der", type: "spki" }).toString("base64") !== value) {
    throw new Error("DEVICE_PUBLIC_KEY_INVALID");
  }
  return { publicKey: key, keyId: createHash("sha256").update(der).digest("hex") };
}

export function sealDevicePayload(pilot: DevicePilotKey, householdId: string, purpose: string, value: unknown) {
  const bytes = Buffer.from(JSON.stringify(value), "utf8");
  try {
    return sealDeviceBytes(pilot, householdId, purpose, bytes);
  } finally {
    bytes.fill(0);
  }
}

export function sealDeviceBytes(pilot: DevicePilotKey, householdId: string, purpose: string, bytes: Buffer) {
  const key = randomBytes(32);
  try {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(JSON.stringify(["device-payload-v1", householdId, purpose, pilot.keyId])));
    const ciphertext = Buffer.concat([
      cipher.update(bytes), cipher.final(), cipher.getAuthTag(),
    ]);
    const wrappedKey = publicEncrypt({
      key: pilot.publicKey,
      padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256",
    }, key);
    return {
      version: 1 as const, keyId: pilot.keyId, wrappedKey: wrappedKey.toString("base64"),
      iv: iv.toString("base64"), ciphertext: ciphertext.toString("base64"),
    };
  } finally {
    key.fill(0);
  }
}
