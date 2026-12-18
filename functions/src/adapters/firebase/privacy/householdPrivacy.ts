import { constants, publicEncrypt } from "node:crypto";
import { FieldValue, type DocumentData, type Firestore } from "firebase-admin/firestore";
import type { DevicePilotKey } from "./devicePilot";
import { decodeProtectedDocument, openMap, sealCaptureFields, sealField, sealFieldKeys } from "./fieldCipher";
import { readProtectedHomeMonth } from "./homeMonth";
import { readProtectedAssetStatistics, type AssetStatisticsRequest } from "./assetStatistics";
import { readProtectedLedgerPage, type LedgerRange } from "./searchPage";
import { privateFieldNames, privacyHouseholdId } from "./fieldPolicy";
import { HouseholdKeys, type KeyService } from "./householdKeys";
import { protectedFirestore, wasEncryptedField, type FirestoreCodec } from "./protectedFirestore";
import { measurePrivateFieldWork } from "../../../observability/interactiveLatency";
import { bindDeviceWork, deviceWorkFor } from "./deviceWork";
import { categoryDisplayDocument } from "../categories/categoryCatalogDocument";
import { classificationStorage } from "./publicClassification";
import { captureWriteKey } from "./deviceCaptureFields";

const keyStores = new WeakMap<Firestore, HouseholdKeys>();
const root = /^households\/([^/]+)$/;
const reserved = /^(privateFieldsV1|privateHouseholdIdV1)(\.|$)/;

export async function isProtectedHousehold(db: Firestore, id: string): Promise<boolean> {
  const [house] = await db.getAll(db.collection("households").doc(id), { fieldMask: ["encryptionVersion"] });
  return house.get("encryptionVersion") !== undefined;
}

export function privacyFirestore(raw: Firestore, kms: KeyService): Firestore {
  const keys = new HouseholdKeys(raw, kms);
  const db = protectedFirestore(raw, createHouseholdCodec(keys));
  bindDeviceWork(db, raw);
  keyStores.set(db, keys);
  return db;
}

function memberAccess(db: Firestore, id: string, uid: string, memberId: string, includeCatalog = false, devicePublicKey?: string) {
  const keys = keyStores.get(db);
  if (!keys) throw new Error("PRIVATE_KEY_MISSING");
  return keys.forMember(id, uid, memberId, includeCatalog, devicePublicKey);
}

/** 등록 권한을 검사한 요청에서만 호출합니다. 가구 키는 저장소 안에서 세션 공개키로 바로 감쌉니다. */
export async function wrapDeviceEnrollmentKey(
  db: Firestore, id: string, uid: string, memberId: string, device: DevicePilotKey,
) {
  const key = await keyStores.get(db)?.get(id);
  if (!key || key.length !== 32) throw new Error("PRIVATE_KEY_MISSING");
  return publicEncrypt({
    key: device.publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256",
    oaepLabel: Buffer.from(JSON.stringify(["household-enroll-v1", id, uid, memberId, device.keyId])),
  }, key).toString("base64");
}

export async function readMemberCategoryCatalog(db: Firestore, id: string, uid: string, memberId: string) {
  const access = await memberAccess(db, id, uid, memberId, true);
  if (!access) return;
  const doc = access.catalog;
  const data = doc?.data();
  if (!doc || !data) return;
  if (access.kind === "plain") return "privateFieldsV1" in data ? undefined : data;
  const display = categoryDisplayDocument(data, id);
  if (display) return display;
  const key = await access.loadKey();
  if (!key) throw new Error("PRIVATE_KEY_MISSING");
  return decodeProtectedDocument(key, id, doc.ref.path, data);
}

export async function readMemberHomeMonth(db: Firestore, id: string, uid: string, memberId: string, month: string) {
  const access = await memberAccess(db, id, uid, memberId);
  if (!access) return undefined;
  if (access.kind === "plain") return { kind: "fallback" as const };
  return readProtectedHomeMonth(access.root, month, access.loadKey());
}

export async function readMemberLedgerPage(
  db: Firestore, id: string, uid: string, memberId: string,
  transactionType: "expense" | "income" | "all", afterId?: string, range?: LedgerRange, devicePublicKey?: string,
  knownMonths?: Record<string, string>, gzipHeader = false,
  options: { overview?: boolean; monthCache?: boolean; local?: boolean } = {},
) {
  if (options.local && !options.monthCache) return undefined;
  if ((options.overview || options.monthCache) && (!devicePublicKey || !knownMonths)) return undefined;
  const access = await memberAccess(db, id, uid, memberId, false, devicePublicKey);
  if (!access || (devicePublicKey !== undefined && (access.kind !== "protected" || !access.pilot))) return undefined;
  if (access.kind === "plain") return { kind: "fallback" as const };
  const key = options.local ? "local" : access.loadKey();
  return readProtectedLedgerPage(access.root, key, transactionType, afterId, range, access.pilot, knownMonths, gzipHeader, {
    overview: options.overview, monthCache: options.monthCache ? { uid, memberId } : undefined,
  });
}

export async function readMemberAssetStatistics(
  db: Firestore, id: string, uid: string, memberId: string, request: AssetStatisticsRequest,
) {
  const access = await memberAccess(db, id, uid, memberId);
  if (!access) return undefined;
  if (access.kind === "plain") return { kind: "fallback" as const };
  return readProtectedAssetStatistics(access.root, access.loadKey(), request);
}

export async function openMemberFields(
  db: Firestore, id: string, uid: string, memberId: string,
  items: Array<{ path: string; fields: Record<string, string> }>, devicePublicKey?: string,
) {
  const access = await memberAccess(db, id, uid, memberId, false, devicePublicKey);
  if (!access) return undefined;
  const key = access.kind === "protected" && await access.loadKey();
  if (!key) throw new Error("PRIVATE_KEY_MISSING");
  if (devicePublicKey !== undefined) {
    if (!access.pilot) return undefined;
    return { sealedKeys: sealFieldKeys(key, id, access.pilot, items) };
  }
  return { items: items.map(({ path, fields }) => openMap(key, id, path, fields, true)) };
}

export function createHouseholdCodec(keys: HouseholdKeys): FirestoreCodec {
  return {
    async encode(path, data, mode, repair, transaction) {
      const household = root.exec(path);
      if (household) {
        if ("encryptionVersion" in data || "encryptedHouseholdKey" in data ||
            (mode === "set" && data.lifecycleState !== "purged")) {
          throw new Error("PRIVATE_METADATA_OVERWRITE");
        }
        return mode === "create" ? { ...data, ...await keys.forCreation(household[1]) } : data;
      }
      if (Object.keys(data).some(name => reserved.test(name))) throw new Error("PRIVATE_RESERVED_FIELD");
      if (path.startsWith("notification_debug_logs/")) {
        const owner = privacyHouseholdId(path, data);
        if (!owner || data.parserOutcome !== "rejected") throw new Error("INVALID_DIAGNOSTIC_SCOPE");
        return { ...data, ...await keys.diagnosticExpiry(owner, path, mode === "merge") };
      }
      data = classificationStorage(path, data, mode === "set" || mode === "create");
      const names = privateFieldNames(path, data);
      if (!names.length && !repair) return data;
      const id = privacyHouseholdId(path, data);
      if (!id) throw new Error("PRIVATE_OWNER_MISSING");
      const capture = captureWriteKey(transaction, id, path, mode);
      const work = capture ? undefined : deviceWorkFor(id);
      const key = work || capture ? undefined : await keys.get(id);
      if (!key && !work && !capture) return data;
      if (repair) {
        if (mode !== "update" || repair.snapshot.ref.path !== path || privacyHouseholdId(path, repair.original) !== id) {
          throw new Error("PRIVACY_HOUSEHOLD_MISMATCH");
        }
        for (const name of privateFieldNames(path, repair.original)) {
          if (!Object.prototype.hasOwnProperty.call(data, name) && !wasEncryptedField(repair.snapshot, name)) names.push(name);
        }
      }
      const output = { ...data };
      const fields: DocumentData = {};
      const partial = mode === "update" || mode === "merge";
      const originalValue = (name: string) => repair && !Object.prototype.hasOwnProperty.call(data, name)
        ? repair.original[name] : data[name];
      const toSeal: DocumentData = {};
      for (const name of names) {
        if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(name) || name in Object.prototype) throw new Error("PRIVATE_FIELD_NAME_INVALID");
        const value = originalValue(name);
        if (!(value instanceof FieldValue && value.isEqual(FieldValue.delete()))) toSeal[name] = value;
      }
      const sealed = capture ? sealCaptureFields(capture.publicKey, id, path, toSeal, capture.grant)
        : work && Object.keys(toSeal).length ? await work.write(path, toSeal) : undefined;
      for (const name of names) {
        const remove = !Object.prototype.hasOwnProperty.call(toSeal, name);
        if (!partial && remove) throw new Error("PRIVATE_INVALID_TRANSFORM");
        const encrypted = remove ? FieldValue.delete() : sealed ? sealed[name]
          : measurePrivateFieldWork("privacy-field-seal", () => sealField(key!, id, path, name, toSeal[name]));
        // 평문 문서의 필드만 삭제하면 Firestore는 빈 암호문 map을 만들지 않습니다.
        // 이때 소유자 표시만 새로 생기면 이후 복호화할 수 없습니다.
        if (!remove && !path.startsWith("households/")) output.privateHouseholdIdV1 = id;
        if (mode === "update") output["privateFieldsV1." + name] = encrypted;
        else fields[name] = encrypted;
        if (partial) output[name] = FieldValue.delete();
        else delete output[name];
      }
      if (mode !== "update") output.privateFieldsV1 = fields;
      return output;
    },
    async decode(path, data, projected) {
      if (root.test(path)) {
        const { encryptedHouseholdKey: _wrapped, ...metadata } = data;
        return metadata;
      }
      if ("closing" in data && /^households\/[^/]+\/deviceAssetClosings\/[^/]+$/.test(path)) {
        throw new Error("PRIVATE_FIELD_CONFLICT");
      }
      if (!("privateFieldsV1" in data) && !("privateHouseholdIdV1" in data)) return data;
      const id = privacyHouseholdId(path, data);
      if (!id) throw new Error("PRIVATE_OWNER_MISSING");
      const { privateFieldsV1, privateHouseholdIdV1: _id, ...clear } = data;
      // 최상위 컬렉션에서 공개 필드만 조회하면 소유자 표시만 남을 수 있습니다.
      // 평문으로 노출된 보호 필드나 손상된 전체 문서는 허용하지 않습니다.
      if (projected && privateFieldsV1 === undefined) {
        if (privateFieldNames(path, clear).length) throw new Error("PRIVATE_FIELD_CONFLICT");
        return clear;
      }
      const work = deviceWorkFor(id);
      const key = work ? undefined : await keys.get(id);
      if (!key && !work) throw new Error("PRIVATE_KEY_MISSING");
      const values = work ? await work.read(path, privateFieldsV1) : openMap(key!, id, path, privateFieldsV1);
      if (Object.keys(values).some(name => Object.prototype.hasOwnProperty.call(clear, name))) throw new Error("PRIVATE_FIELD_CONFLICT");
      return { ...clear, ...values };
    },
  };
}
