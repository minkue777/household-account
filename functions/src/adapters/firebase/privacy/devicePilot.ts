import { constants, createCipheriv, createHash, createPublicKey, publicEncrypt, randomBytes } from "node:crypto";
import type { DocumentData, Firestore, Transaction } from "firebase-admin/firestore";

export interface DevicePilotKey {
  readonly publicKey: string;
  readonly keyId: string;
}

// 운영 설정의 단일 ID와 대상 가구의 명시적 참여 표시가 모두 필요합니다.
// 같은 이름의 가구, 새 보호 가구, 논리 삭제 가구는 자동으로 포함하지 않습니다.
export function matchesDevicePilot(id: string, configuration?: DocumentData, house?: DocumentData) {
  return configuration?.version === 1 && configuration.householdId === id &&
    house?.devicePilot === true && house.encryptionVersion === 1 &&
    (house.lifecycleState ?? "active") === "active" && house.deletedAt == null;
}

async function pilotHouse(db: Firestore, id: string, transaction?: Transaction) {
  const [configuration, house] = await (transaction ?? db).getAll(db.doc("operations/devicePrivacyPilot"),
    db.collection("households").doc(id));
  return matchesDevicePilot(id, configuration.data(), house.data()) ? house.data() : undefined;
}

export async function isDevicePilot(db: Firestore, id: string) {
  return Boolean(await pilotHouse(db, id));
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
  return { publicKey: value, keyId: createHash("sha256").update(der).digest("hex") };
}

export async function getDevicePilot(
  db: Firestore, id: string, closing?: { transaction: Transaction; calculatedAt: string },
): Promise<DevicePilotKey | null> {
  const record = (await pilotHouse(db, id, closing?.transaction))?.devicePilotKey;
  if (!record) return null;
  if (closing) {
    // 지연 실행이라도 예약 시각에 등록되지 않은 키로 과거 마감을 만들지 않습니다.
    const registeredAt = record.registeredAt?.toMillis();
    const scheduledAt = Date.parse(closing.calculatedAt);
    if (!Number.isFinite(registeredAt) || !Number.isFinite(scheduledAt)) throw new Error("DEVICE_CLOSING_TIME_INVALID");
    if (registeredAt > scheduledAt) return null;
  }
  const pilot = parseDevicePublicKey(record.publicKey);
  if (pilot.keyId !== record.keyId) throw new Error("DEVICE_PUBLIC_KEY_MISMATCH");
  return pilot;
}

export function sealDevicePayload(pilot: DevicePilotKey, householdId: string, purpose: string, value: unknown) {
  const key = randomBytes(32);
  try {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(JSON.stringify(["device-payload-v1", householdId, purpose, pilot.keyId])));
    const ciphertext = Buffer.concat([
      cipher.update(JSON.stringify(value), "utf8"), cipher.final(), cipher.getAuthTag(),
    ]);
    const wrappedKey = publicEncrypt({
      key: createPublicKey({ key: Buffer.from(pilot.publicKey, "base64"), format: "der", type: "spki" }),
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
