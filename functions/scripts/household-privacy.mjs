import { applicationDefault, initializeApp } from "firebase-admin/app";
import { FieldPath, getFirestore, Timestamp } from "firebase-admin/firestore";
import { createHash, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { open, readFile, realpath } from "node:fs/promises";
import { dirname, relative, resolve, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync, gunzipSync } from "node:zlib";
import { requireProductionProject } from "./project-config.cjs";
import { HouseholdKeys, cloudKeyService, protectedMetadata } from "../lib/adapters/firebase/privacy/householdKeys.js";
import { createHouseholdCodec } from "../lib/adapters/firebase/privacy/householdPrivacy.js";
import { privateFieldNames, privacyHouseholdId } from "../lib/adapters/firebase/privacy/fieldPolicy.js";
import { restorePrivateValue, serializePrivateValue, openField, sealField } from "../lib/adapters/firebase/privacy/fieldCipher.js";

function check(ok, code) {
  if (!ok) throw Object.assign(new Error(code), { safeCode: code });
}

// 기존 금융 자료 중 특정 가구의 문서만 수집합니다. 가구 전체를 덮어쓰는 복구는 하지 않습니다.
const globalCollections = [
  "expenses", "recurring_expenses", "balances", "categories", "budgetTransfers",
  "merchant_rules", "assets", "stock_holdings", "crypto_holdings", "asset_history",
  "asset_snapshots", "dividend_events", "dividend_snapshots", "captureReceipts",
  "shortcutReceipts", "shortcutHttpReceipts", "assetLifecycleAuditRecords", "outboxEvents",
  "notification_debug_logs",
];

async function* pages(query) {
  const ordered = query.orderBy(FieldPath.documentId()).limit(500);
  let page = await ordered.get();
  while (page.size) {
    yield* page.docs;
    if (page.size < 500) break;
    page = await ordered.startAfter(page.docs.at(-1)).get();
  }
}

async function* inventory(db, home) {
  for (const col of await home.listCollections()) {
    for await (const doc of pages(col)) {
      yield doc;
      if (col.id === "assets") {
        for (const nested of await doc.ref.listCollections()) yield* pages(nested);
      }
    }
  }
  for (const name of globalCollections) {
    yield* pages(db.collection(name).where("householdId", "==", home.id));
  }
  for (const context of await db.collection("commandReceipts").listDocuments()) {
    yield* pages(context.collection("receipts").where("householdId", "==", home.id));
  }
  for await (const doc of pages(db.collection("operationsMigrationPlans").where("scope.householdId", "==", home.id))) {
    yield doc;
    yield* pages(doc.ref.collection("candidates"));
  }
}

const digest = value => createHash("sha256").update(JSON.stringify(serializePrivateValue(value),
  (_k, v) => v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v)).digest("hex");

function previewCodec(key, id) {
  return createHouseholdCodec({ get: async owner => {
    check(owner === id, "WRONG_OWNER");
    return key;
  } });
}

function statsKey(path) {
  const parts = path.split("/");
  return parts.at(-2);
}

export async function writeArchive(file, kms, project, id, metadata, rows) {
  const secret = randomBytes(32);
  const scope = "backup:" + id;
  const wrapped = await kms.wrap(scope, secret);
  const plaintext = gzipSync(JSON.stringify(serializePrivateValue({ metadata, rows }))).toString("base64");
  const body = sealField(secret, scope, project, "backup", plaintext);
  const handle = await open(file, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify({ version: 1, wrapped, body }));
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function restoreArchive(file, kms, project, id) {
  const { version, wrapped, body } = JSON.parse(await readFile(file, "utf8"));
  check(version === 1, "ARCHIVE_VERSION");
  const scope = "backup:" + id;
  const secret = await kms.unwrap(scope, wrapped);
  const payload = openField(secret, scope, project, "backup", body);
  return JSON.parse(gunzipSync(Buffer.from(payload, "base64")).toString("utf8"), restorePrivateValue);
}

export async function scan(db, home, codec) {
  const counts = {}, pending = [], seen = new Set();
  let protectedCount = 0;
  for await (const doc of inventory(db, home)) {
    const path = doc.ref.path;
    const data = doc.data();
    const diagnostic = doc.ref.parent.id === "notification_debug_logs";
    const unsealed = privateFieldNames(path, data);
    if (!diagnostic && !unsealed.length && !data.privateFieldsV1) continue;
    check(privacyHouseholdId(path, data) === home.id && !seen.has(path), "INVENTORY_SCOPE");
    seen.add(path);
    counts[statsKey(path)] = (counts[statsKey(path)] ?? 0) + 1;
    const clear = await codec.decode(path, data);
    if (diagnostic) {
      check(data.parserOutcome === "rejected", "DIAGNOSTIC_OUTCOME");
      if (data.privacyExpiresAt instanceof Timestamp) continue;
    } else if (!unsealed.length) {
      protectedCount++;
      continue;
    }
    if (!diagnostic) {
      const encoded = await codec.encode(path, clear, "set");
      check(!privateFieldNames(path, encoded).length && isDeepStrictEqual(await codec.decode(path, encoded), clear),
        "ROUNDTRIP_FAILED");
      check(Buffer.byteLength(JSON.stringify(encoded)) < 1_000_000, "DOCUMENT_TOO_LARGE");
      check(!(clear.provenance?.captureLineageId && !clear.captureLineageId), "LEGACY_CAPTURE_NEEDS_REPAIR");
    }
    // 진단 원문은 장기 백업에서 제외하고 만료 시각 설정 대상만 기록합니다.
    pending.push({ path, version: doc.updateTime, first: doc.createTime, data: diagnostic ? null : clear });
  }
  return { counts, pending, protectedCount };
}

export async function migrate(db, home, codec, rows) {
  let verified = 0;
  for (let n = 0; n < rows.length; n += 120) {
    const group = rows.slice(n, n + 120);
    const refs = group.map(row => db.doc(row.path));
    const current = await db.getAll(...refs);
    const batch = db.batch();
    let changes = 0;
    for (const [i, row] of group.entries()) {
      const { path, data, version } = row;
      const doc = current[i];
      check(doc.ref.path === path, "GET_ORDER");
      if (!doc.exists || !doc.updateTime.isEqual(version)) {
        // 이미 보호된 동시 변경이나 TTL 삭제가 있으면 건드리지 않고 마지막 전수 검사에서 확인합니다.
        if (!doc.exists || doc.get("privateFieldsV1") || doc.get("privacyExpiresAt")) continue;
        check(false, "CONCURRENT_CHANGE_PREPARE_AGAIN");
      }
      check(privacyHouseholdId(path, doc.data()) === home.id, "WRITE_SCOPE");
      const condition = { lastUpdateTime: version };
      if (data === null) {
        check(doc.ref.parent.id === "notification_debug_logs" && doc.get("parserOutcome") === "rejected", "DIAGNOSTIC_SCOPE");
        batch.update(doc.ref, { privacyExpiresAt: Timestamp.fromMillis(row.first.toMillis() + 72 * 3600_000) }, condition);
      } else {
        check(isDeepStrictEqual(await codec.decode(path, doc.data()), data), "PREIMAGE_MISMATCH");
        const values = Object.fromEntries(privateFieldNames(path, data).map(k => [k, data[k]]));
        // 정책 선택에 사용하는 공개 필드도 인자로 전달하고 변경은 암호문·원래 필드에만 한정합니다.
        const encoded = await codec.encode(path, data, "update");
        const delta = Object.fromEntries(Object.entries(encoded).filter(([k]) =>
          Object.hasOwn(values, k) || k === "privateHouseholdIdV1" || k.startsWith("privateFieldsV1.")));
        check(Object.keys(values).length && Object.keys(delta).length >= Object.keys(values).length * 2, "EMPTY_DELTA");
        batch.update(doc.ref, delta, condition);
      }
      changes++;
    }
    if (changes) {
      const results = await batch.commit();
      const after = await db.getAll(...refs);
      const writes = new Set(results.map(r => r.writeTime.valueOf()));
      for (const [i, doc] of after.entries()) {
        if (!doc.exists || !writes.has(doc.updateTime.valueOf())) continue;
        const row = group[i];
        if (row.data !== null) {
          check(isDeepStrictEqual(await codec.decode(row.path, doc.data()), row.data), "RESTORED_VALUE_MISMATCH");
        } else check(doc.get("privacyExpiresAt") instanceof Timestamp, "EXPIRY_MISSING");
        verified++;
      }
    }
    if (n && n % 3000 === 0) console.log("checked", n, "/", rows.length);
  }
  console.log("verifiedWrites", verified);
}

async function main() {
  const [mode, path] = process.argv.slice(2);
  const project = process.env.HH_PROJECT;
  requireProductionProject(project);
  const name = process.env.HH_TARGET_NAME;
  check(project && name && !process.env.FIRESTORE_EMULATOR_HOST &&
    ["prepare", "apply", "verify", "enable-new", "check-backup"].includes(mode), "USAGE");
  const file = path && resolve(path);
  if (file) {
    const repo = await realpath(fileURLToPath(new URL("../../", import.meta.url)));
    const rel = relative(repo, await realpath(dirname(file)));
    check(rel.startsWith("..") || isAbsolute(rel), "BACKUP_MUST_BE_EXTERNAL");
  }
  const credential = applicationDefault();
  const db = getFirestore(initializeApp({ credential, projectId: project }));
  const kms = cloudKeyService(() => project, async () => (await credential.getAccessToken()).access_token);
  try {
    const found = await db.collection("households").where("name", "==", name).limit(2).get();
    check(found.size === 1 && found.docs[0].get("lifecycleState") === "active", "HOUSEHOLD_NOT_UNIQUE_ACTIVE");
    const target = found.docs[0], home = target.ref;
    check(target.get("householdId") === home.id, "HOUSEHOLD_ID_MISMATCH");
    const keys = new HouseholdKeys(db, kms);
    const enabled = protectedMetadata(target.data());
    const current = { encryptionVersion: target.get("encryptionVersion"), encryptedHouseholdKey: target.get("encryptedHouseholdKey") };
    if (mode === "prepare") {
      check(file, "BACKUP_PATH_REQUIRED");
      const metadata = enabled ? current : await keys.createMetadata(home.id);
      const codec = previewCodec(await kms.unwrap(home.id, metadata.encryptedHouseholdKey), home.id);
      const { counts, pending, protectedCount } = await scan(db, home, codec);
      await writeArchive(file, kms, project, home.id, metadata, pending);
      const saved = await restoreArchive(file, kms, project, home.id);
      check(digest(saved) === digest({ metadata, rows: pending }), "BACKUP_MISMATCH");
      console.log(JSON.stringify({ counts, pending: pending.length, protectedCount, backupVerified: true }));
      return;
    }
    if (mode === "apply" || mode === "check-backup") {
      check(file, "BACKUP_PATH_REQUIRED");
      const { metadata, rows } = await restoreArchive(file, kms, project, home.id);
      check(protectedMetadata(metadata) && Array.isArray(rows), "ARCHIVE_INVALID");
      if (enabled) check(isDeepStrictEqual(current, metadata), "KEY_MISMATCH");
      const codec = previewCodec(await kms.unwrap(home.id, metadata.encryptedHouseholdKey), home.id);
      for (const { path, data } of rows) {
        if (data === null) continue;
        check(privacyHouseholdId(path, data) === home.id, "BACKUP_SCOPE");
        const encoded = await codec.encode(path, data, "set");
        check(isDeepStrictEqual(await codec.decode(path, encoded), data), "BACKUP_VALUE_MISMATCH");
      }
      console.log("restored", rows.length);
      if (mode === "check-backup") return;
      if (!enabled) await home.update(metadata, { lastUpdateTime: target.updateTime });
      await migrate(db, home, codec, rows);
    } else check(enabled, "NOT_PROTECTED");
    const { counts, protectedCount, pending } = await scan(db, home, createHouseholdCodec(keys));
    console.log(JSON.stringify({ counts, protectedCount, remaining: pending.length }));
    check(!pending.length, "PLAINTEXT_REMAINS_PREPARE_AGAIN");
    if (mode === "enable-new") {
      const config = db.doc("operations/householdPrivacy");
      await db.runTransaction(async tx => {
        const [state, settings] = await tx.getAll(home, config);
        check(state.get("lifecycleState") === "active" && protectedMetadata(state.data()), "HOUSEHOLD_CHANGED");
        check(!settings.exists || (settings.get("version") === 1 && settings.get("encryptNewHouseholds") === true),
          "EXISTING_POLICY_CONFLICT");
        if (!settings.exists) tx.create(config, { version: 1, encryptNewHouseholds: true });
      });
      check((await config.get()).get("encryptNewHouseholds") === true, "POLICY_WRITE_FAILED");
      console.log("newHouseholdsEnabled", true);
    }
  } finally {
    await db.terminate();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => {
  // SDK 오류 메시지에 문서 경로, 원문 또는 값이 포함될 수 있습니다.
  console.error(error.safeCode ?? (/^PRIVATE_[A-Z0-9_]+$/.test(error.message) ? error.message : "PRIVACY_OPERATION_FAILED"),
    typeof error.code === "number" ? error.code : "", error.stack?.split("\n").find(line => line.includes("household-privacy.mjs:"))?.match(/mjs:\d+:\d+/)?.[0] ?? "");
  process.exitCode = 1;
});
