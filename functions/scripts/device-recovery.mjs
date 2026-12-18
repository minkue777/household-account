import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, hkdfSync, randomBytes, randomUUID } from "node:crypto";
import { lstat, open, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { gzipSync, gunzipSync } from "node:zlib";
import { applicationDefault, deleteApp, initializeApp } from "firebase-admin/app";
import { FieldPath, getFirestore, Timestamp } from "firebase-admin/firestore";
import { requireOperationsProject } from "./project-config.cjs";
import { matchesDevicePilot } from "../lib/adapters/firebase/privacy/devicePilot.js";
import { decodeProtectedDocument, restorePrivateValue, serializePrivateValue } from "../lib/adapters/firebase/privacy/fieldCipher.js";
import { privateFieldNames, privacyHouseholdId } from "../lib/adapters/firebase/privacy/fieldPolicy.js";
import { cloudKeyService, protectedMetadata } from "../lib/adapters/firebase/privacy/householdKeys.js";
import { parseLocalDate } from "../lib/platform/shared-kernel/seoulDateTime.js";

// 현재 가계부를 구성하는 금융 자료만 읽습니다. 가구 루트, 인증, 초대, 원문, 진단,
// 명령 접수증, 발송 대기열, 운영 설정과 캐시는 백업에 복사하지 않습니다.
const householdCollections = [
  "ledgerTransactions", "ledgerDedupKeys", "captureRecords", "recurringPlans", "recurringExecutions",
  "deviceCaptureInbox", "deviceCaptureDedup", "deviceMarketClosings", "deviceDividendDisclosures",
  "categories", "categorySettings", "categoryCatalog", "homePreferences",
  "registeredCards", "merchantRules", "paymentConfigurationMeta", "assetOwnerProfiles", "assets",
  "assetSnapshots", "deviceAssetClosings", "assetAutomationPlans", "assetAutomationPlanRevisions",
  "assetAutomationExecutions", "assetAutomationRestorationRevisions", "dividendEvents", "dividendAnnualViews",
];
const assetCollections = ["positions", "positionHistory"];
const topLevelCollections = ["dividend_events", "dividend_snapshots", "recurring_expenses"];
const protectedCollections = new Set([
  "ledgerTransactions", "localCurrencyBalances", "assets", "positions", "assetSnapshots", "deviceAssetClosings",
]);
const purpose = Buffer.from("household-backup-v1");
const maxBytes = 256 * 1024 * 1024;

class RecoveryError extends Error {}
function check(ok, label = "RECOVERY_INVALID") {
  if (!ok) throw new RecoveryError(label);
}

// 외부 라이브러리 오류에 파일 경로, 가구 식별자, 원문 등이 포함될 수 있습니다.
async function guarded(label, action) {
  try { return await action(); }
  catch (error) { throw error instanceof RecoveryError ? error : new RecoveryError(label); }
}

async function paths(directory, code, mode) {
  check(Buffer.isBuffer(code) && code.length === 32, "RECOVERY_CODE_INVALID");
  check(typeof directory === "string" && isAbsolute(directory), "RECOVERY_DIRECTORY_INVALID");
  const repo = await realpath(fileURLToPath(new URL("../../", import.meta.url)));
  const root = await realpath(directory);
  const rel = relative(repo, root);
  check(isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep), "RECOVERY_OUTSIDE_REPOSITORY_REQUIRED");
  check((await lstat(root)).isDirectory(), "RECOVERY_DIRECTORY_INVALID");
  const files = { backup: join(root, "household.backup") };
  if (mode !== "open") files.device = join(root, "device.gk1");
  for (const path of Object.values(files)) {
    const info = await lstat(path).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (mode === "create") check(!info, "RECOVERY_FILE_EXISTS");
    else check(info?.isFile() && info.size > 0 && info.size <= maxBytes, "RECOVERY_FILE_INVALID");
  }
  return files;
}

async function save(path, value) {
  const file = await open(path, "wx", 0o600);
  try {
    await file.writeFile(value);
    await file.sync();
  } finally { await file.close(); }
}

async function snapshot(db, householdName) {
  return db.runTransaction(async tx => {
    const houses = db.collection("households");
    const config = (await tx.get(db.doc("operations/devicePrivacyPilot"))).data();
    const named = await tx.get(houses.where("name", "==", householdName).select().limit(2));
    const marked = await tx.get(houses.where("devicePilot", "==", true).select().limit(2));
    const home = named.docs[0]?.ref;
    check(named.size === 1 && marked.size === 1 && marked.docs[0].id === home.id &&
      config?.householdId === home.id && config.enabledAt instanceof Timestamp &&
      config.enabledAt.toMillis() <= named.readTime.toMillis(), "RECOVERY_PILOT_REQUIRED");
    const house = (await tx.get(home)).data();
    check(house?.name === householdName && house.householdId === home.id &&
      matchesDevicePilot(home.id, config, house) && protectedMetadata(house), "RECOVERY_PILOT_REQUIRED");

    const rows = [];
    async function collect(query, assets = false) {
      const ordered = query.orderBy(FieldPath.documentId()).limit(500);
      let page = await tx.get(ordered);
      for (;;) {
        for (const doc of page.docs) {
          rows.push({ path: doc.ref.path, data: doc.data() });
          if (assets) {
            for (const name of assetCollections) await collect(doc.ref.collection(name));
          }
        }
        if (page.size < 500) return;
        page = await tx.get(ordered.startAfter(page.docs.at(-1)));
      }
    }
    for (const name of householdCollections) await collect(home.collection(name), name === "assets");
    for (const name of topLevelCollections) await collect(db.collection(name).where("householdId", "==", home.id));
    return { householdId: home.id, wrapped: house.encryptedHouseholdKey, readTime: named.readTime, rows };
  }, { readOnly: true });
}

function seal(key, aad, plaintext) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  return Buffer.concat([iv, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}

function unseal(key, aad, packet) {
  check(packet.length > 28);
  const cipher = createDecipheriv("aes-256-gcm", key, packet.subarray(0, 12));
  cipher.setAAD(aad);
  cipher.setAuthTag(packet.subarray(-16));
  const plaintext = cipher.update(packet.subarray(12, -16));
  try {
    cipher.final();
    return plaintext;
  } catch (error) {
    plaintext.fill(0);
    throw error;
  }
}

function context({ projectId, householdId }) {
  return Buffer.from(JSON.stringify(["household-recovery-v1", projectId, householdId]));
}

// 원래 필드 암호문과 기기용 봉투를 함께 보관해 백업 파일 하나와 복구 코드로 열 수 있습니다.
// 백업은 기기 봉투와 키를 공유하지 않습니다.
function archive(code, data) {
  const salt = randomBytes(16);
  const serialized = JSON.stringify(serializePrivateValue(data));
  check(Buffer.byteLength(serialized) <= maxBytes, "RECOVERY_TOO_LARGE");
  const payload = gzipSync(serialized);
  const key = Buffer.from(hkdfSync("sha256", code, salt, purpose, 32));
  try { return Buffer.concat([salt, seal(key, purpose, payload)]); }
  finally { key.fill(0); payload.fill(0); }
}

function unpack(code, bytes) {
  const key = Buffer.from(hkdfSync("sha256", code, bytes.subarray(0, 16), purpose, 32));
  let compressed, decoded;
  try {
    compressed = unseal(key, purpose, bytes.subarray(16));
    decoded = gunzipSync(compressed, { maxOutputLength: maxBytes });
    return JSON.parse(decoded.toString("utf8"), restorePrivateValue);
  } finally { key.fill(0); compressed?.fill(0); decoded?.fill(0); }
}

function validScope(path, id) {
  const parts = path.split("/");
  if (parts.some(item => !item.trim() || item === "." || item === "..")) return false;
  // 이전에 만든 백업의 검증만 지원하며 새 백업에는 포함하지 않습니다.
  if (parts.length === 2) return parts[0] === "balances" || topLevelCollections.includes(parts[0]);
  if (parts[0] !== "households" || parts[1] !== id) return false;
  if (parts.length === 4) return parts[2] === "localCurrencyBalances" || householdCollections.includes(parts[2]);
  return parts.length === 6 && parts[2] === "assets" && assetCollections.includes(parts[4]);
}

function checkValues(data, collection, docId) {
  // 이전 항목 분리에서 대체된 원본은 날짜 두 칸이 함께 비어 있을 수 있다.
  // 복구 시 날짜를 추정하거나 활성 거래로 바꾸지 않고 당시 값을 보존한다.
  const replacedSplit = collection === "ledgerTransactions" && data.schemaVersion === 2 &&
    data.lifecycleState === "superseded" && data.accountingDate === "" && data.date === "" &&
    [data.derivedFromTransactionId, data.splitGroupId, data.splitOriginalId].some(v => typeof v === "string" && v.trim());
  for (const name of ["accountingDate", "approvalDate", "localDate", "paymentDate", "recordDate",
    "firstActivatedOn", "nextDueDate", "snapshotDate"]) {
    if (name === "accountingDate" && replacedSplit) continue;
    if (data[name] != null) check(typeof data[name] === "string" && parseLocalDate(data[name]).kind === "success",
      "RECOVERY_DATE_INVALID_" + collection.toUpperCase() + "_" + name.toUpperCase() + "_" +
      (data[name] === "" ? "EMPTY" : data[name] instanceof Timestamp ? "TIMESTAMP" : typeof data[name] === "string" ? "FORMAT" : "TYPE"));
  }
  for (const name of ["recurringTargetMonth", "firstApplicableMonth", "lastProcessedMonth", "targetMonth",
    "lastAppliedMonth", "lastRegisteredMonth", "processedThroughMonth"]) {
    if (data[name] != null) check(typeof data[name] === "string" &&
      /^\d{4}-(0[1-9]|1[0-2])$/.test(data[name]), "RECOVERY_MONTH_INVALID");
  }
  if (collection === "assetSnapshots" || collection === "deviceAssetClosings") {
    check(data.localDate === docId, "RECOVERY_DATE_INVALID_" + collection.toUpperCase() + "_DOCUMENT");
  }
  for (const day of [data.dayOfMonth, data.configuredDay]) {
    if (day != null) check(Number.isInteger(day) && day >= 1 && day <= 31, "RECOVERY_DAY_INVALID");
  }
  if (data.amountInWon != null) check(Number.isSafeInteger(data.amountInWon), "RECOVERY_AMOUNT_INVALID");
  function checkFields(value) {
    if (!value || typeof value !== "object" || value instanceof Timestamp) return;
    for (const [name, child] of Object.entries(value)) {
      check(!/^(?:raw|rawMessage|rawPayload|rawText|rawNotification|fullText|encryptedHouseholdKey|apiKey|accessToken|refreshToken|privateKey|inviteCode|invitationCode|password|secret)$/i.test(name),
        "RECOVERY_UNEXPECTED_PRIVATE_DATA");
      checkFields(child);
    }
  }
  checkFields(data);
}

function validateRows({ householdId, rows }, key, opened) {
  const seen = new Set(), counts = {};
  let encryptedFields = 0;
  for (const { path, data } of rows) {
    check(validScope(path, householdId) && !seen.has(path) &&
      privacyHouseholdId(path, data) === householdId, "RECOVERY_SCOPE_INVALID");
    seen.add(path);
    check(privateFieldNames(path, data).length === 0, "RECOVERY_PLAINTEXT_FIELD");
    const collection = path.split("/").at(-2), docId = path.split("/").at(-1);
    const active = data.deletedAt == null && !["deleted", "superseded"].includes(data.lifecycleState);
    if (active && protectedCollections.has(collection)) {
      check(Object.hasOwn(data, "privateFieldsV1"), "RECOVERY_MISSING_ENCRYPTED_FIELDS");
    }
    const clear = Object.hasOwn(data, "privateFieldsV1")
      ? decodeProtectedDocument(key, householdId, path, data) : data;
    if (active && collection === "ledgerTransactions") {
      check(Number.isSafeInteger(clear.amountInWon ?? clear.amount), "RECOVERY_AMOUNT_INVALID");
    }
    if (collection === "categoryCatalog" && docId === "current") {
      check(Array.isArray(clear.categories), "RECOVERY_CATALOG_INVALID");
    }
    checkValues(clear, collection, docId);
    encryptedFields += Object.keys(data.privateFieldsV1 ?? {}).length;
    counts[collection] = (counts[collection] ?? 0) + 1;
    opened?.push({ path, data: clear });
  }
  check(encryptedFields > 0, "RECOVERY_NO_ENCRYPTED_FIELDS");
  return { verified: true, documents: seen.size, encryptedFields, counts };
}

async function inspect(files, code, callback, expected) {
  const data = unpack(code, await readFile(files.backup));
  const { device, readTime, projectId, householdId } = data;
  check(data.version === 1 && readTime instanceof Timestamp && readTime.toMillis() > 0 &&
    readTime.toMillis() <= Date.now() + 300_000 && /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(projectId) &&
    typeof householdId === "string" && householdId.trim() && !householdId.includes("/") && Array.isArray(data.rows));
  check(/^gk1\.[A-Za-z0-9_-]{80}$/.test(device));
  if (files.device) check(await readFile(files.device, "utf8") === device, "RECOVERY_DEVICE_MISMATCH");
  if (expected) check(isDeepStrictEqual(data, expected), "RECOVERY_ROUNDTRIP_FAILED");
  const key = unseal(code, context(data), Buffer.from(device.slice(4), "base64url"));
  const rows = callback ? [] : undefined;
  let summary;
  try { summary = validateRows(data, key, rows); }
  finally { key.fill(0); }
  if (callback) await callback({ projectId, householdId, readTime, rows });
  return summary;
}

export async function prepareRecovery({ projectId, householdName, directory, code }) {
  return guarded("RECOVERY_PREPARE_FAILED", async () => {
    check(typeof projectId === "string" && !projectId.startsWith("demo-") &&
      typeof householdName === "string" && householdName.length && householdName.trim() === householdName,
      "RECOVERY_TARGET_REQUIRED");
    const files = await paths(directory, code, "create");
    await guarded("RECOVERY_PROJECT_MISMATCH", () => requireOperationsProject(projectId));
    const credential = applicationDefault();
    const app = initializeApp({ projectId, credential }, "recovery-" + randomUUID());
    let data;
    try {
      const { householdId, readTime, rows, wrapped } = await guarded("RECOVERY_READ_FAILED",
        () => snapshot(getFirestore(app), householdName));
      const kms = cloudKeyService(() => projectId, async () => (await credential.getAccessToken()).access_token);
      const key = await guarded("RECOVERY_KEY_UNAVAILABLE", () => kms.unwrap(householdId, wrapped));
      try {
        check(key.length === 32, "RECOVERY_KEY_INVALID");
        const device = "gk1." + seal(code, context({ projectId, householdId }), key).toString("base64url");
        data = { version: 1, projectId, householdId, readTime, device, rows };
        await guarded("RECOVERY_FIELD_INVALID", () => validateRows(data, key));
      } finally { key.fill(0); }
    } finally { await deleteApp(app); }
    const bytes = archive(code, data);
    check(bytes.length <= maxBytes, "RECOVERY_TOO_LARGE");
    await save(files.backup, bytes);
    await save(files.device, data.device);
    return inspect(files, code, undefined, data);
  });
}

export async function verifyRecovery({ directory, code }) {
  return guarded("RECOVERY_VERIFY_FAILED", async () => inspect(await paths(directory, code, "verify"), code));
}

function inboxPublicKey(key, id) {
  const info = Buffer.from(JSON.stringify(["device-inbox-private-v1", id]));
  const seed = Buffer.from(hkdfSync("sha256", key, Buffer.alloc(32), info, 32));
  const der = Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), seed]);
  try {
    const privateKey = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
    return createPublicKey(privateKey).export({ format: "jwk" }).x;
  } finally { seed.fill(0); der.fill(0); }
}

// 별도 운영 명령에서만 실행합니다. 등록 기기의 공개키를 그대로 신뢰하거나 기존 키를 덮어쓰지 않습니다.
export async function stageDeviceInbox({ directory, code, projectId, kmsAccountHash }) {
  return guarded("RECOVERY_STAGE_FAILED", async () => {
    check(kmsAccountHash === undefined || (typeof kmsAccountHash === "string" &&
      /^[a-f0-9]{64}$/.test(kmsAccountHash)), "RECOVERY_KMS_ACCOUNT_INVALID");
    const files = await paths(directory, code, "verify");
    const data = unpack(code, await readFile(files.backup));
    const { householdId, device } = data;
    check(projectId === data.projectId && !projectId.startsWith("demo-") &&
      typeof householdId === "string" && householdId && !householdId.includes("/") &&
      data.version === 1 && /^gk1\.[A-Za-z0-9_-]{80}$/.test(device) &&
      device === await readFile(files.device, "utf8"), "RECOVERY_DEVICE_MISMATCH");
    await guarded("RECOVERY_PROJECT_MISMATCH", () => requireOperationsProject(projectId));
    const key = unseal(code, context(data), Buffer.from(device.slice(4), "base64url"));
    try {
      check(validateRows(data, key).counts.categoryCatalog, "RECOVERY_CATALOG_REQUIRED");
      const publicKey = inboxPublicKey(key, householdId);
      const keyHash = createHash("sha256").update(publicKey).digest("hex");
      const app = initializeApp({ projectId, credential: applicationDefault() }, "stage-" + randomUUID());
      try {
        const db = getFirestore(app);
        return await db.runTransaction(async tx => {
          const target = db.doc("operations/devicePrivacyPilot");
          const cfg = (await tx.get(target)).data();
          const home = db.doc("households/" + householdId);
          const house = (await tx.get(home)).data();
          check(house?.householdId === householdId && matchesDevicePilot(householdId, cfg, house) &&
            protectedMetadata(house) && cfg.enabledAt instanceof Timestamp, "RECOVERY_PILOT_REQUIRED");
          check(cfg.inboxPublicKey === undefined || cfg.inboxPublicKey === publicKey, "RECOVERY_KEY_MISMATCH");
          if (cfg.inboxReady === true || cfg.inboxPublicKey !== undefined || cfg.inboxKmsAccountHash !== undefined) {
            check(cfg.inboxKmsAccountHash === kmsAccountHash, "RECOVERY_KMS_ACCOUNT_MISMATCH");
          }
          const catalog = home.path + "/categoryCatalog/current";
          const current = (await tx.get(db.doc(catalog))).data();
          check(current?.privateFieldsV1?.categories &&
            Array.isArray(decodeProtectedDocument(key, householdId, catalog, current).categories), "RECOVERY_CATALOG_REQUIRED");
          const members = await tx.get(home.collection("memberships").where("lifecycleState", "==", "active"));
          check(members.size > 0, "RECOVERY_NO_ACTIVE_MEMBERS");
          const now = members.readTime.toMillis();
          let deviceAccounts = 0;
          for (const member of members.docs) {
            const link = member.data();
            check(link.householdId === householdId && link.principalUid === member.id && link.status === "active" &&
              typeof link.memberId === "string" && link.memberId.trim(), "RECOVERY_DEVICE_NOT_READY");
            if (kmsAccountHash && createHash("sha256").update(JSON.stringify(
              [householdId, member.id, link.memberId])).digest("hex") === kmsAccountHash) continue;
            const receipt = (await tx.get(db.doc(home.path + "/deviceReadiness/" + member.id))).data();
            check(receipt?.memberId === link.memberId && receipt.keyHash === keyHash &&
              receipt.confirmedAt instanceof Timestamp && receipt.confirmedAt.toMillis() <= now &&
              receipt.expiresAt instanceof Timestamp && receipt.expiresAt.toMillis() > now &&
              receipt.expiresAt.toMillis() - receipt.confirmedAt.toMillis() === 7 * 86400_000, "RECOVERY_DEVICE_NOT_READY");
            deviceAccounts++;
          }
          check(deviceAccounts > 0, "RECOVERY_NO_DEVICE_MEMBERS");
          check(deviceAccounts === members.size - (kmsAccountHash ? 1 : 0), "RECOVERY_KMS_ACCOUNT_MISMATCH");
          if (cfg.inboxReady !== true || cfg.inboxPublicKey !== publicKey) {
            tx.update(target, { inboxReady: true, inboxPublicKey: publicKey,
              ...(kmsAccountHash ? { inboxKmsAccountHash: kmsAccountHash } : {}) });
          }
          return { staged: true, accounts: members.size };
        });
      } finally { await deleteApp(app); }
    } finally { key.fill(0); }
  });
}

export async function withRecovery({ directory, code }, callback) {
  return guarded("RECOVERY_OPEN_FAILED", async () => {
    check(typeof callback === "function");
    return inspect(await paths(directory, code, "open"), code, callback);
  });
}
