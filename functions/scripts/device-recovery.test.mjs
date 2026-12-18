import assert from "node:assert/strict";
import { createHash, randomBytes, webcrypto } from "node:crypto";
import { mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Timestamp } from "firebase-admin/firestore";
import { protectedMetadata } from "../lib/adapters/firebase/privacy/householdKeys.js";
import { sealField } from "../lib/adapters/firebase/privacy/fieldCipher.js";

// 실제 프로젝트 파일, 인증, Firestore, KMS에 접근하지 않고 공개 진입점을 그대로 실행합니다.
const projectId = "finance-fixture", householdName = "가상 가구", id = "home-1";
const root = "households/" + id;
const now = new Timestamp(1710000000, 123456789);
const harness = globalThis.recoveryFixtures = { Timestamp, protectedMetadata };
const mocks = new Map([
  ["./project-config.cjs", "export const requireOperationsProject = id => h.current.checkProject(id)"],
  ["firebase-admin/app", `
    export const applicationDefault = () => ({});
    export const initializeApp = ({projectId}) => h.current.init(projectId);
    export const deleteApp = () => h.current.closed++;
  `],
  ["firebase-admin/firestore", `
    export const { Timestamp } = h;
    export const FieldPath = { documentId: () => "__name__" };
    export const getFirestore = () => h.current.db;
  `],
  ["../lib/adapters/firebase/privacy/householdKeys.js", `
    export const { protectedMetadata } = h;
    export const cloudKeyService = () => h.current.kms;
  `],
]);
const hooks = registerHooks({
  resolve(specifier, context, next) {
    const source = mocks.get(specifier);
    if (source && context.parentURL.endsWith("/device-recovery.mjs")) {
      return { shortCircuit: true, url: "data:text/javascript," +
        encodeURIComponent("const h = globalThis.recoveryFixtures;" + source) };
    }
    return next(specifier, context);
  },
});
const { prepareRecovery, verifyRecovery, withRecovery, stageDeviceInbox } = await import("./device-recovery.mjs");
hooks.deregister();

test("기존 이관 백업은 가구 키와 별도로 백업용 KMS 권한이 있어야 생성 및 복구할 수 있습니다", async t => {
  const { writeArchive, restoreArchive } = await import("./household-privacy.mjs");
  const f = await fixture(t);
  const original = join(f.directory, "original.hhb");
  const other = join(f.directory, "other.hhb");
  const vault = new Map();
  let blocked = false;
  function check(scope) {
    if (blocked && scope === "backup:" + id) throw new Error("KMS_OFFLINE");
  }
  const kms = {
    async wrap(scope, secret) { check(scope); vault.set(scope, secret); return "wrapped"; },
    async unwrap(scope) { check(scope); return vault.get(scope); },
  };
  const rows = [{ path: f.ledger, data: { merchant: "가상 가맹점" } }];
  const metadata = { encryptionVersion: 1, encryptedHouseholdKey: await kms.wrap(id, f.key) };
  const save = file => writeArchive(file, kms, projectId, id, metadata, rows);
  const restore = () => restoreArchive(original, kms, projectId, id);
  await save(original);
  assert.ok(!(await readFile(original, "utf8")).includes(rows[0].data.merchant));
  blocked = true;
  assert.deepEqual(await kms.unwrap(id), f.key);
  assert.ok(sealField(await kms.unwrap(id), id, f.ledger, "merchant", rows[0].data.merchant));
  await assert.rejects(save(other), /KMS_OFFLINE/);
  await assert.rejects(readFile(other), { code: "ENOENT" });
  await assert.rejects(restore(), /KMS_OFFLINE/);
  blocked = false;
  assert.deepEqual(await restore(), { metadata, rows });
});

class Query {
  constructor(path) { this.path = path; }
  where(name, op, value) { assert.equal(op, "=="); this.filter = row => row[name] === value; return this; }
  select() { this.idsOnly = true; return this; }
  orderBy(name) { assert.equal(name, "__name__"); return this; }
  limit(size) { this.size = size; return this; }
  startAfter(last) { this.after = last.ref.path; return this; }
}

function fakeStore(docs, reads) {
  function reference(path) {
    return { path, id: path.split("/").at(-1), collection: name => new Query(path + "/" + name) };
  }
  function document(path, data) {
    const ref = reference(path);
    return { ref, id: ref.id, data: () => data };
  }
  async function get(target) {
    reads.add(target.path);
    if (!(target instanceof Query)) return document(target.path, docs.get(target.path));
    const page = [...docs.keys()].sort().filter(path =>
      path.slice(0, path.lastIndexOf("/")) === target.path && (!target.after || path > target.after) &&
      (!target.filter || target.filter(docs.get(path)))
    ).slice(0, target.size).map(path => document(path, target.idsOnly ? {} : docs.get(path)));
    return { docs: page, size: page.length, readTime: now };
  }
  return {
    collection: name => new Query(name), doc: reference,
    runTransaction(action, options) {
      if (options) assert.deepEqual(options, { readOnly: true });
      const update = (target, values) => {
        assert.equal(options, undefined);
        assert.equal(target.path, "operations/devicePrivacyPilot");
        Object.assign(docs.get(target.path), values);
      };
      return action({ get, update });
    },
  };
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "household-recovery-"));
  t.after(async () => {
    for (const file of await readdir(directory)) await unlink(join(directory, file));
    await rmdir(directory);
  });
  const code = randomBytes(32), key = randomBytes(32);
  const house = { householdId: id, devicePilot: true, lifecycleState: "active", name: householdName,
    encryptionVersion: 1, encryptedHouseholdKey: "dummy-wrapped-secret", inviteCode: "never-back-up" };
  const config = { version: 1, householdId: id, enabledAt: now };
  const ledger = root + "/ledgerTransactions/entry";
  const docs = new Map([
    [root, house], ["operations/devicePrivacyPilot", config],
    [root + "/memberships/member", { apiKey: "never-back-up" }],
    [root + "/shortcutCredentials/test", { secret: "never-back-up" }],
    ["notification_debug_logs/debug", { rawMessage: "never-back-up" }],
    ["dividend_events/other", { householdId: "another-home" }],
    [root + "/registeredCards/card", { householdId: id, cardCompanyCode: "dummy-card" }],
    [root + "/homePreferences/home", { householdId: id, left: "expense" }],
  ]);
  function encrypted(path, visible, values) {
    docs.set(path, { householdId: id, ...visible, privateFieldsV1: Object.fromEntries(
      Object.entries(values).map(([field, value]) => [field, sealField(key, id, path, field, value)]),
    ) });
  }
  encrypted(ledger, { accountingDate: "2024-02-29", createdAt: now }, { amountInWon: 12500, memo: "가상 메모" });
  encrypted(root + "/categoryCatalog/current", {}, { categories: [{ name: "테스트", budget: 13000 }] });
  encrypted(root + "/assets/asset", {}, { name: "가상 계좌" });
  encrypted(root + "/assets/asset/positions/p", {}, { quantity: 0.25 });
  encrypted(root + "/assets/asset/positionHistory/h", {}, { quantity: 0.2, storedAt: now });
  encrypted("dividend_events/d", { paymentDate: "2024-03-10" }, { totalAmount: 500 });
  const reads = new Set();
  const f = {
    config, house, docs, ledger, reads, encrypted, key, unwrapped: Buffer.from(key),
    directory, code, options: { projectId, householdName, directory, code },
    device: join(directory, "device.gk1"), backup: join(directory, "household.backup"),
    calls: 0, checks: 0, closed: 0, db: fakeStore(docs, reads),
    checkProject(value) {
      if (value !== projectId) throw new Error("never-back-up");
      this.checks++;
    },
    init(value) { assert.equal(value, projectId); assert.ok(this.checks); },
    kms: { unwrap(owner, wrapped) {
      assert.equal(owner, id);
      assert.equal(wrapped, "dummy-wrapped-secret");
      f.calls++;
      return f.unwrapped;
    } },
  };
  harness.current = f;
  return f;
}

async function inboxFixture(t) {
  const f = await fixture(t);
  await prepareRecovery(f.options);
  const master = await webcrypto.subtle.importKey("raw", f.key, "HKDF", false, ["deriveBits"]);
  const seed = await webcrypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32),
    info: Buffer.from(JSON.stringify(["device-inbox-private-v1", id])) }, master, 256);
  const x = await webcrypto.subtle.importKey("pkcs8",
    Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), Buffer.from(seed)]), "X25519", true, ["deriveBits"]);
  const { x: publicKey } = await webcrypto.subtle.exportKey("jwk", x);
  const keyHash = createHash("sha256").update(publicKey).digest("hex");
  const ready = { confirmedAt: now, expiresAt: Timestamp.fromMillis(now.toMillis() + 7 * 86400_000), keyHash };
  for (const memberId of ["a", "b"]) {
    f.docs.set(root + "/memberships/" + memberId, { principalUid: memberId, memberId,
      householdId: id, status: "active", lifecycleState: "active" });
  }
  f.docs.set(root + "/deviceReadiness/a", { ...ready, memberId: "a" });
  return { f, publicKey, ready };
}

function accountHash(...parts) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

test("모든 활성 계정의 확인과 백업에서 유도한 공개키가 일치해야만 수신 설정을 준비합니다", async t => {
  const { f, publicKey, ready } = await inboxFixture(t);
  const stage = () => stageDeviceInbox(f.options);
  await assert.rejects(stage(), /DEVICE_NOT_READY/);
  f.docs.set(root + "/deviceReadiness/b", { ...ready, memberId: "b", keyHash: "wrong" });
  await assert.rejects(stage(), /DEVICE_NOT_READY/);
  f.docs.set(root + "/deviceReadiness/b", { ...ready, memberId: "b", expiresAt: now });
  await assert.rejects(stage(), /DEVICE_NOT_READY/);
  assert.equal(f.config.inboxReady, undefined);
  f.docs.set(root + "/deviceReadiness/b", { ...ready, memberId: "b" });
  assert.deepEqual(await stage(), { staged: true, accounts: 2 });
  assert.equal(f.config.inboxPublicKey, publicKey);
  assert.equal(f.config.inboxReady, true);
  await assert.rejects(stageDeviceInbox({ ...f.options, kmsAccountHash: accountHash(id, "b", "b") }),
    /KMS_ACCOUNT_MISMATCH/);
  assert.equal(f.config.inboxKmsAccountHash, undefined);
  f.config.inboxPublicKey = "changed";
  await assert.rejects(stage(), /KEY_MISMATCH/);
  assert.equal(f.config.inboxPublicKey, "changed");
  assert.equal(f.calls, 1);
});

test("가구·계정·회원이 모두 일치하는 활성 계정 한 곳만 제외하고 수신 키와 예외를 고정합니다", async t => {
  const { f, publicKey, ready } = await inboxFixture(t);
  const member = f.docs.get(root + "/memberships/b");
  member.memberId = "member-b";
  const hash = accountHash(id, "b", member.memberId);
  const stage = kmsAccountHash => stageDeviceInbox({ ...f.options, kmsAccountHash });
  for (const invalid of [null, "", hash.toUpperCase(), [hash], hash + "," + hash]) {
    await assert.rejects(stage(invalid), /KMS_ACCOUNT_INVALID/);
  }
  for (const wrong of [undefined, accountHash("other", "b", member.memberId),
    accountHash(id, "other", member.memberId), accountHash(id, "b", "old")]) {
    await assert.rejects(stage(wrong), /DEVICE_NOT_READY/);
  }
  member.status = "inactive";
  await assert.rejects(stage(hash), /DEVICE_NOT_READY/);
  member.status = "active";
  member.lifecycleState = "inactive";
  await assert.rejects(stage(hash), /KMS_ACCOUNT_MISMATCH/);
  member.lifecycleState = "active";
  const path = root + "/deviceReadiness/a";
  for (const change of [{ expiresAt: now }, { keyHash: "wrong" }, { memberId: "other" }]) {
    f.docs.set(path, { ...ready, memberId: "a", ...change });
    await assert.rejects(stage(hash), /DEVICE_NOT_READY/);
  }
  f.docs.set(path, { ...ready, memberId: "a" });
  f.docs.set(root + "/memberships/c", { ...member, principalUid: "c", memberId: "member-c" });
  await assert.rejects(stage(hash), /DEVICE_NOT_READY/);
  f.docs.set(root + "/deviceReadiness/c", { ...ready, memberId: "member-c" });
  assert.equal(f.config.inboxReady, undefined);
  assert.equal(f.config.inboxKmsAccountHash, undefined);
  const result = { staged: true, accounts: 3 };
  assert.deepEqual(await stage(hash), result);
  assert.deepEqual(await stage(hash), result);
  assert.equal(f.config.inboxKmsAccountHash, hash);
  assert.equal(f.config.inboxPublicKey, publicKey);
  f.docs.set(root + "/deviceReadiness/b", { ...ready, memberId: member.memberId });
  await assert.rejects(stage(), /KMS_ACCOUNT_MISMATCH/);
  await assert.rejects(stage(accountHash(id, "a", "a")), /KMS_ACCOUNT_MISMATCH/);
  assert.equal(f.config.inboxKmsAccountHash, hash);
  f.config.inboxPublicKey = "changed";
  await assert.rejects(stage(hash), /KEY_MISMATCH/);
  assert.equal(f.config.inboxPublicKey, "changed");
  assert.equal(f.calls, 1);
});

test("기기에서 확인한 계정이 하나도 없으면 예외만으로 수신을 시작할 수 없습니다", async t => {
  const { f } = await inboxFixture(t);
  f.docs.delete(root + "/memberships/a");
  await assert.rejects(stageDeviceInbox({ ...f.options, kmsAccountHash: accountHash(id, "b", "b") }),
    /NO_DEVICE_MEMBERS/);
  assert.equal(f.config.inboxReady, undefined);
  assert.equal(f.config.inboxKmsAccountHash, undefined);
});

test("한 번만 키를 열고 두 사본을 대조하며 브라우저에서 기존 키를 복원합니다", async t => {
  const f = await fixture(t);
  const summary = await prepareRecovery(f.options);
  assert.deepEqual(summary, { verified: true, documents: 8, encryptedFields: 8, counts: {
    ledgerTransactions: 1, categoryCatalog: 1, homePreferences: 1, registeredCards: 1,
    assets: 1, positions: 1, positionHistory: 1, dividend_events: 1,
  } });
  assert.equal(f.calls, 1);
  assert.equal(f.closed, 1);
  assert.deepEqual(f.unwrapped, Buffer.alloc(32));
  assert.ok(![...f.reads].some(name => /member|shortcut|notification|invitation|outbox/i.test(name)));
  harness.current = undefined;
  assert.deepEqual(await verifyRecovery(f.options), summary);
  const device = await readFile(f.device, "utf8"), backup = await readFile(f.backup);
  assert.match(device, /^gk1\.[A-Za-z0-9_-]{80}$/);
  assert.ok([f.key, f.code, "가상 메모", "dummy-card", id, device, "never-back-up"].every(v => !backup.includes(v)));
  const packet = Buffer.from(device.slice(4), "base64url");
  const imported = await webcrypto.subtle.importKey("raw", f.code, "AES-GCM", false, ["decrypt"]);
  const decrypt = owner => webcrypto.subtle.decrypt({ name: "AES-GCM", iv: packet.subarray(0, 12),
    additionalData: Buffer.from(JSON.stringify(["household-recovery-v1", projectId, owner])),
  }, imported, packet.subarray(12));
  assert.deepEqual(Buffer.from(await decrypt(id)), f.key);
  await assert.rejects(decrypt("different-owner"));
  await unlink(f.device);
  await assert.rejects(verifyRecovery(f.options), /FILE_INVALID/);
  let restored;
  assert.deepEqual(await withRecovery(f.options, data => { restored = data; }), summary);
  assert.ok(restored.readTime.isEqual(now));
  const rows = new Map(restored.rows.map(({ path, data }) => [path, data]));
  assert.equal(rows.get(f.ledger).memo, "가상 메모");
  assert.equal(rows.get(f.ledger).amountInWon, 12500);
  assert.ok(rows.get(f.ledger).createdAt.isEqual(now));
  assert.ok(rows.get(root + "/assets/asset/positionHistory/h").storedAt.isEqual(now));
  assert.equal(rows.get(root + "/assets/asset/positions/p").quantity, 0.25);
  assert.ok(!JSON.stringify(restored).includes("never-back-up"));
});

test("다른 프로젝트, 명칭 또는 복구 코드와 저장소 안의 경로를 거부합니다", async t => {
  const f = await fixture(t);
  for (const change of [{ projectId: "other-project" }, { projectId: "demo-ignore" },
    { code: randomBytes(31) }, { code: "bad-code" }, { householdName: "다른 이름" },
    { directory: import.meta.dirname }, { directory: "." }]) {
    await assert.rejects(prepareRecovery({ ...f.options, ...change }), /^Error: RECOVERY_/);
  }
  assert.equal(f.calls, 0);
  assert.deepEqual(await readdir(f.directory), []);
});

test("동명 가구, 중복 참여, 비활성 가구, 누락되거나 불일치한 설정은 키를 열지 않습니다", async t => {
  const f = await fixture(t);
  for (const extra of [{ name: householdName }, { devicePilot: true }]) {
    f.docs.set("households/other", extra);
    await assert.rejects(prepareRecovery(f.options), /PILOT_REQUIRED/);
    f.docs.delete("households/other");
  }
  for (const [object, field, value] of [[f.house, "devicePilot", false], [f.house, "lifecycleState", "deleted"],
    [f.house, "deletedAt", now], [f.house, "householdId", "other"], [f.house, "encryptionVersion", 2],
    [f.config, "householdId", "other"], [f.config, "version", 2], [f.config, "enabledAt", null],
    [f.config, "enabledAt", new Timestamp(now.seconds + 1, 0)]]) {
    const original = object[field];
    object[field] = value;
    await assert.rejects(prepareRecovery(f.options), /PILOT_REQUIRED/);
    object[field] = original;
  }
  assert.equal(f.calls, 0);
});

test("500건을 넘긴 마지막 필드의 경로 변경과 잘못된 날짜, 범위, 원문, 혼합 저장을 거부합니다", async t => {
  const f = await fixture(t);
  for (let n = 0; n < 500; n++) {
    f.encrypted(root + "/ledgerTransactions/" + n, { accountingDate: "2024-02-29" }, { amountInWon: n + 1 });
  }
  const row = f.docs.get(f.ledger);
  const { privateFieldsV1 } = row;
  const bad = (name, value) => ({ ...privateFieldsV1, [name]: sealField(f.key, id, f.ledger, name, value) });
  for (const change of [
    { accountingDate: "2023-02-29" }, { recurringTargetMonth: "2024-13" }, { householdId: "other" },
    { amountInWon: 123 }, { privateFieldsV1: bad("amountInWon", 0.1) }, { privateFieldsV1: { memo: privateFieldsV1.memo } },
    { privateFieldsV1: bad("memo", { rawMessage: "never-back-up" }) },
    { privateFieldsV1: { ...privateFieldsV1, memo: sealField(f.key, id, "other", "memo", "금지") } },
  ]) {
    f.unwrapped = Buffer.from(f.key);
    f.docs.set(f.ledger, { ...row, ...change });
    await assert.rejects(prepareRecovery(f.options), /^Error: RECOVERY_/);
    assert.deepEqual(f.unwrapped, Buffer.alloc(32));
    assert.deepEqual(await readdir(f.directory), []);
  }
  f.unwrapped = Buffer.from(f.key);
  f.docs.set(f.ledger, row);
  assert.equal((await prepareRecovery(f.options)).counts.ledgerTransactions, 501);
});

test("암호문 전부가 누락되어도 비공개 원문이나 외부 오류를 반환하지 않습니다", async t => {
  const f = await fixture(t);
  delete f.docs.get(f.ledger).privateFieldsV1;
  await assert.rejects(prepareRecovery(f.options), /MISSING_ENCRYPTED_FIELDS/);
  f.kms.unwrap = () => { throw new Error("never-back-up"); };
  await assert.rejects(prepareRecovery(f.options), /^Error: RECOVERY_KEY_UNAVAILABLE$/);
  assert.deepEqual(await readdir(f.directory), []);
  assert.equal(f.closed, 2);
});

test("대체된 구형 분리 원본의 빈 날짜만 그대로 보존하고 활성 거래의 빈 날짜는 거부합니다", async t => {
  const f = await fixture(t);
  const data = f.docs.get(f.ledger);
  Object.assign(data, { schemaVersion: 2, accountingDate: "", date: "", splitGroupId: "old", lifecycleState: "active" });
  await assert.rejects(prepareRecovery(f.options), /DATE_INVALID/);
  data.lifecycleState = "superseded";
  f.unwrapped = Buffer.from(f.key);
  await prepareRecovery(f.options);
  await withRecovery(f.options, ({ rows }) => {
    const old = rows.find(row => row.path === f.ledger).data;
    assert.equal(old.lifecycleState, "superseded");
    assert.equal(old.accountingDate, "");
  });
});

test("어느 파일도 덮어쓰지 않으며 코드 불일치, 변조, 교차 결합을 검출합니다", async t => {
  const f = await fixture(t);
  for (const path of [f.device, f.backup]) {
    await writeFile(path, "keep");
    await assert.rejects(prepareRecovery(f.options), /FILE_EXISTS/);
    assert.equal(await readFile(path, "utf8"), "keep");
    await unlink(path);
  }
  assert.equal(f.calls, 0);
  await prepareRecovery(f.options);
  const backup = await readFile(f.backup);
  const device = await readFile(f.device, "utf8");
  await assert.rejects(verifyRecovery({ ...f.options, code: randomBytes(32) }), /VERIFY_FAILED/);
  await writeFile(f.device, "gk1." + randomBytes(60).toString("base64url"));
  await assert.rejects(verifyRecovery(f.options), /DEVICE_MISMATCH/);
  await writeFile(f.device, device);
  let visited = false;
  for (const offset of [0, 16, 28, backup.length - 1]) {
    const damaged = Buffer.from(backup);
    damaged[offset] ^= 1;
    await writeFile(f.backup, damaged);
    await assert.rejects(verifyRecovery(f.options), /VERIFY_FAILED/);
    await assert.rejects(withRecovery(f.options, () => { visited = true; }), /OPEN_FAILED/);
  }
  assert.equal(visited, false);
});
