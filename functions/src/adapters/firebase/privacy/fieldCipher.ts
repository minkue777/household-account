import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { Timestamp, type DocumentData } from "firebase-admin/firestore";
import { privateFieldNames, privacyHouseholdId } from "./fieldPolicy";
import { sealDevicePayload, type DevicePilotKey } from "./devicePilot";
import { measurePrivateFieldWork } from "../../../observability/interactiveLatency";
import { createFieldWriter, deriveReceivedField, fieldPrefix, validFieldPrefix, type QuickEditGrant } from "./deviceCaptureFields";

const timestamp = "__privateTimestamp";
const fieldName = /^[a-zA-Z][a-zA-Z0-9_]*$/;

export function serializePrivateValue(value: unknown): unknown {
  if (value instanceof Date) return serializePrivateValue(Timestamp.fromDate(value));
  if (value instanceof Timestamp) return { [timestamp]: [value.seconds, value.nanoseconds] };
  if (value === null || typeof value === "boolean" || typeof value === "string" ||
      (typeof value === "number" && Number.isFinite(value))) return value;
  if (Array.isArray(value)) return value.map(serializePrivateValue);
  if (typeof value === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(value))
    && !Object.prototype.hasOwnProperty.call(value, timestamp)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, serializePrivateValue(v)]));
  }
  throw new Error("PRIVATE_FIELD_UNSUPPORTED_TYPE");
}

export function restorePrivateValue(_key: string, value: unknown): unknown {
  if (value && typeof value === "object" && timestamp in value) {
    const parts = value[timestamp];
    if (!Array.isArray(parts) || parts.length !== 2) throw new Error("PRIVATE_FIELD_INVALID_TIMESTAMP");
    return new Timestamp(parts[0], parts[1]);
  }
  return value;
}

function fieldAad(householdId: string, path: string, name: string) {
  return Buffer.from(JSON.stringify(["household-field-v1", householdId, path, name]));
}

export function fieldContext(key: Buffer, salt: Buffer, householdId: string, path: string, name: string) {
  if (key.length !== 32) throw new Error("PRIVATE_KEY_INVALID");
  if (!validFieldPrefix(salt)) throw new Error("PRIVATE_FIELD_INVALID");
  const aad = fieldAad(householdId, path, name);
  return { aad, derived: salt.length === 16 ? Buffer.from(hkdfSync("sha256", key, salt, aad, 32))
    : deriveReceivedField(key, householdId, salt, aad) };
}

export function validFieldSalts(path: string, fields: DocumentData): boolean {
  const entries = Object.entries(fields);
  return entries.length > 0 && privateFieldNames(path, fields).length === entries.length &&
    entries.every(([name, value]) => {
      if (!fieldName.test(name) || typeof value !== "string" || (value.length !== 24 && value.length !== 64)) return false;
      const salt = Buffer.from(value, "base64");
      return validFieldPrefix(salt) && salt.toString("base64") === value;
    });
}

export function sealFieldKeys(key: Buffer, id: string, pilot: DevicePilotKey,
  items: Array<{ path: string; fields: Record<string, string> }>) {
  // 가구 키는 서버에만 두고 기존 필드 암호문과 동일한 경로·필드·salt로 파생합니다.
  const maps = items.map(({ path, fields }) => Object.fromEntries(Object.entries(fields).map(([name, salt]) => {
    const { derived } = fieldContext(key, Buffer.from(salt, "base64"), id, path, name);
    const encoded = derived.toString("base64");
    derived.fill(0);
    return [name, encoded];
  })));
  return sealDevicePayload(pilot, id, "field-keys", maps);
}

export function sealField(key: Buffer, householdId: string, path: string, name: string, value: unknown): string {
  const salt = randomBytes(16);
  const { aad, derived } = fieldContext(key, salt, householdId, path, name);
  return encrypt(salt, derived, aad, value);
}

export function sealCaptureFields(publicKey: string, householdId: string, path: string, fields: DocumentData, grant?: QuickEditGrant) {
  const writer = createFieldWriter(publicKey, path, grant);
  try {
    return Object.fromEntries(Object.entries(fields).map(([name, value]) => {
      const aad = fieldAad(householdId, path, name);
      return [name, encrypt(writer.prefix, writer.derive(aad), aad, value)];
    }));
  } finally { writer.close(); }
}

function encrypt(prefix: Buffer, derived: Buffer, aad: Buffer, value: unknown): string {
  try {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", derived, iv);
    cipher.setAAD(aad);
    const data = cipher.update(JSON.stringify(serializePrivateValue(value)), "utf8");
    return Buffer.concat([prefix, iv, data, cipher.final(), cipher.getAuthTag()]).toString("base64");
  } finally { derived.fill(0); }
}

export function fieldBytes(encoded: string) {
  if (typeof encoded !== "string") throw new Error("PRIVATE_FIELD_INVALID");
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length <= fieldPrefix(bytes).length + 28 || bytes.toString("base64") !== encoded) throw new Error("PRIVATE_FIELD_INVALID");
  return bytes;
}

export function openField(key: Buffer, householdId: string, path: string, name: string, encoded: string, wire = false): unknown {
  const bytes = fieldBytes(encoded);
  const prefix = fieldPrefix(bytes);
  const { aad, derived } = fieldContext(key, prefix, householdId, path, name);
  return decrypt(bytes, prefix.length, aad, derived, wire);
}

export function openQuickEditFields(publicKey: string, grant: QuickEditGrant, householdId: string, path: string, fields: DocumentData) {
  const sender = createFieldWriter(publicKey, path, grant);
  try {
    return Object.fromEntries(Object.entries(fields).map(([name, value]) => {
      const bytes = fieldBytes(value);
      if (!fieldPrefix(bytes).equals(sender.prefix)) throw new Error("NATIVE_QUICK_EDIT_UNAVAILABLE");
      const aad = fieldAad(householdId, path, name);
      return [name, decrypt(bytes, sender.prefix.length, aad, sender.derive(aad), false)];
    }));
  } finally { sender.close(); }
}

function decrypt(bytes: Buffer, offset: number, aad: Buffer, derived: Buffer, wire: boolean) {
  try {
    const cipher = createDecipheriv("aes-256-gcm", derived, bytes.subarray(offset, offset + 12));
    cipher.setAAD(aad);
    cipher.setAuthTag(bytes.subarray(-16));
    const plaintext = Buffer.concat([cipher.update(bytes.subarray(offset + 12, -16)), cipher.final()]);
    try { return JSON.parse(plaintext.toString("utf8"), wire ? undefined : restorePrivateValue); }
    finally { plaintext.fill(0); }
  } finally { derived.fill(0); }
}

export function openMap(key: Buffer, id: string, path: string, fields: DocumentData, wire = false) {
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) throw new Error("PRIVATE_FIELDS_INVALID");
  return measurePrivateFieldWork("privacy-field-open", () => Object.fromEntries(Object.entries(fields).map(([name, value]) => {
    if (!fieldName.test(name) || typeof value !== "string") {
      throw new Error("PRIVATE_FIELD_INVALID");
    }
    return [name, openField(key, id, path, name, value, wire)];
  })));
}

/** 보호 가구의 표시용 조회는 이관 전 평문, 혼합 저장, 미인증 필드를 허용하지 않습니다. */
export function protectedFields(householdId: string, path: string, stored: DocumentData): DocumentData {
  if (privacyHouseholdId(path, stored) !== householdId || privateFieldNames(path, stored).length) {
    throw new Error("PRIVATE_FIELD_CONFLICT");
  }
  const fields = stored.privateFieldsV1;
  if (!fields || typeof fields !== "object" || Array.isArray(fields) ||
      !Object.keys(fields).length || privateFieldNames(path, fields).length !== Object.keys(fields).length) {
    throw new Error("PRIVATE_FIELDS_INVALID");
  }
  return fields;
}

export function decodeProtectedDocument(key: Buffer, householdId: string, path: string, stored: DocumentData) {
  const fields = protectedFields(householdId, path, stored);
  const { privateFieldsV1, ...clear } = stored;
  return { ...clear, ...openMap(key, householdId, path, fields) };
}
