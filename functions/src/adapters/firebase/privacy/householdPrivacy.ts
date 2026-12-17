import { FieldValue, type DocumentData, type Firestore } from "firebase-admin/firestore";
import { openField, sealField } from "./fieldCipher";
import { privateFieldNames, privacyHouseholdId } from "./fieldPolicy";
import { HouseholdKeys, type KeyService } from "./householdKeys";
import { protectedFirestore, type FirestoreCodec } from "./protectedFirestore";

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
  keyStores.set(db, keys);
  return db;
}

export async function openMemberFields(
  db: Firestore, id: string, uid: string, memberId: string,
  items: Array<{ path: string; fields: Record<string, string> }>,
): Promise<DocumentData[] | undefined> {
  const keys = keyStores.get(db);
  if (!keys) throw new Error("PRIVATE_KEY_MISSING");
  const key = await keys.forMember(id, uid, memberId);
  if (!key) return undefined;
  return items.map(({ path, fields }) => openMap(key, id, path, fields, true));
}

function openMap(key: Buffer, id: string, path: string, fields: DocumentData, wire = false) {
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) throw new Error("PRIVATE_FIELDS_INVALID");
  return Object.fromEntries(Object.entries(fields).map(([name, value]) => {
    if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(name) || typeof value !== "string") {
      throw new Error("PRIVATE_FIELD_INVALID");
    }
    return [name, openField(key, id, path, name, value, wire)];
  }));
}

export function createHouseholdCodec(keys: HouseholdKeys): FirestoreCodec {
  return {
    async encode(path, data, mode) {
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
      const names = privateFieldNames(path, data);
      if (!names.length) return data;
      const id = privacyHouseholdId(path, data);
      if (!id) throw new Error("PRIVATE_OWNER_MISSING");
      const key = await keys.get(id);
      if (!key) return data;
      const output = { ...data };
      const fields: DocumentData = {};
      const partial = mode === "update" || mode === "merge";
      for (const name of names) {
        if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(name)) throw new Error("PRIVATE_FIELD_NAME_INVALID");
        const value = data[name];
        const remove = value instanceof FieldValue && value.isEqual(FieldValue.delete());
        if (!partial && remove) throw new Error("PRIVATE_INVALID_TRANSFORM");
        const encrypted = remove ? FieldValue.delete() : sealField(key, id, path, name, value);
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
    async decode(path, data) {
      if (root.test(path)) {
        const { encryptedHouseholdKey: _wrapped, ...metadata } = data;
        return metadata;
      }
      if (!("privateFieldsV1" in data) && !("privateHouseholdIdV1" in data)) return data;
      const id = privacyHouseholdId(path, data);
      if (!id) throw new Error("PRIVATE_OWNER_MISSING");
      const key = await keys.get(id);
      if (!key) throw new Error("PRIVATE_KEY_MISSING");
      const { privateFieldsV1, privateHouseholdIdV1: _id, ...clear } = data;
      const values = openMap(key, id, path, privateFieldsV1);
      if (Object.keys(values).some(name => Object.prototype.hasOwnProperty.call(clear, name))) throw new Error("PRIVATE_FIELD_CONFLICT");
      return { ...clear, ...values };
    },
  };
}
