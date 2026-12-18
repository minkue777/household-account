import { createHash, randomBytes } from "node:crypto";
import type { Firestore } from "firebase-admin/firestore";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FirebaseHouseholdCommandMembershipAdapter,
  FirebaseHouseholdCommandReceiptAdapter,
  Sha256HouseholdCommandHashAdapter,
} from "../../src/adapters/firebase/commands/firebaseHouseholdCommandInfrastructure";
import {
  isDeviceOnlyHousehold, isKmsAccountRequest, runWithKmsAccount, usesDeviceKey,
} from "../../src/adapters/firebase/privacy/deviceOnly";
import { sealField } from "../../src/adapters/firebase/privacy/fieldCipher";
import { openMemberFields, privacyFirestore } from "../../src/adapters/firebase/privacy/householdPrivacy";
import { createHouseholdCommandRouter } from "../../src/bootstrap/commands/householdCommandRouter";
import { createHouseholdQueryRouter } from "../../src/bootstrap/queries/householdQueryRouter";
import { privateFieldsQuery } from "../../src/bootstrap/queries/privateFieldsQuery";
import { InMemoryFirestore } from "../support/in-memory-firestore";

const householdId = "fixture-house";
const uid = "fixture-user";
const memberId = "fixture-member";
const root = "households/" + householdId;
const policyPath = "operations/devicePrivacyPilot";
const inboxKmsAccountHash = createHash("sha256").update(JSON.stringify([householdId, uid, memberId])).digest("hex");
const policy = { version: 1, householdId, inboxReady: true, inboxKmsAccountHash };

beforeEach(() => {
  vi.stubEnv("DEVICE_ONLY_HOUSEHOLD_ID", householdId);
  vi.stubEnv("DEVICE_KMS_ACCOUNT_HASH", inboxKmsAccountHash);
});
afterEach(() => { vi.unstubAllEnvs(); });

function fixture() {
  const raw = new InMemoryFirestore();
  const key = randomBytes(32);
  const unwrap = vi.fn(async () => key);
  const db = privacyFirestore(raw as unknown as Firestore, {
    wrap: async () => { throw new Error("unexpected wrap"); }, unwrap,
  });
  raw.seed(root, { householdId, encryptionVersion: 1, encryptedHouseholdKey: "fixture" });
  raw.seed(policyPath, policy);
  const memberships = new FirebaseHouseholdCommandMembershipAdapter(db);
  const resolveActor = memberships.resolveActor.bind(memberships);
  memberships.resolveActor = async input => {
    // 가구원이 확인되기 전에는 지정 계정의 UID만으로 예외를 열 수 없습니다.
    expect(usesDeviceKey(input.householdId)).toBe(true);
    return resolveActor(input);
  };
  function bind(principalUid: string, member: string, capabilities = ["household.read", "household.write"]) {
    const membership = { principalUid, householdId, memberId: member, lifecycleState: "active", capabilities };
    raw.seed(memberships.claimReference(principalUid).path, membership);
    raw.seed(root + "/memberships/" + principalUid, membership);
  }
  bind(uid, memberId);
  bind("another", "second");
  return { raw, db, memberships, bind, key, unwrap };
}

describe("한 가구원에게만 허용한 KMS 요청", () => {
  it("동시에 실행되거나 중첩된 다른 요청과 가구 공통 정책에 영향을 주지 않는다", async () => {
    let release!: () => void;
    const pause = new Promise<void>(resolve => { release = resolve; });
    const allowed = runWithKmsAccount(householdId, uid, memberId, async () => {
      expect(isDeviceOnlyHousehold(householdId)).toBe(true);
      expect(usesDeviceKey(householdId)).toBe(false);
      expect(isKmsAccountRequest("another-house")).toBe(false);
      await pause;
      await runWithKmsAccount(householdId, uid, "second", async () => {
        expect(usesDeviceKey(householdId)).toBe(true);
      });
      expect(usesDeviceKey(householdId)).toBe(false);
    });
    expect(usesDeviceKey(householdId)).toBe(true);
    await runWithKmsAccount(householdId, "another", memberId, async () => {
      expect(usesDeviceKey(householdId)).toBe(true);
      release();
      await allowed;
      expect(usesDeviceKey(householdId)).toBe(true);
    });
    expect(usesDeviceKey(householdId)).toBe(true);
  });

  it.each([false, true])("요청 종료 뒤 실행되는 비동기 작업에는 권한이 남지 않는다 (오류 %s)", async fail => {
    let release!: () => void;
    const pause = new Promise<void>(resolve => { release = resolve; });
    let detached!: Promise<boolean>;
    const request = runWithKmsAccount(householdId, uid, memberId, async () => {
      detached = pause.then(() => usesDeviceKey(householdId));
      if (fail) throw new Error("failed");
    });
    if (fail) await expect(request).rejects.toThrow("failed");
    else await request;
    release();
    await expect(detached).resolves.toBe(true);
  });

  it.each([
    { version: 2 }, { householdId: "another-house" }, { inboxReady: false },
    { inboxKmsAccountHash: "f".repeat(64) },
  ])("수신함 설정이 일치하지 않으면 캐시된 키도 사용할 수 없다 (%j)", async change => {
    const { raw, db, key, unwrap } = fixture();
    const path = root + "/ledgerTransactions/expense";
    const fields = { amountInWon: sealField(key, householdId, path, "amountInWon", 3200) };
    const read = () => runWithKmsAccount(householdId, uid, memberId,
      () => openMemberFields(db, householdId, uid, memberId, [{ path, fields }]));
    await expect(read()).resolves.toEqual({ items: [{ amountInWon: 3200 }] });
    raw.seed(policyPath, { ...policy, ...change });
    await expect(read()).rejects.toThrow("PRIVATE_DEVICE_KEY_REQUIRED");
    expect(unwrap).toHaveBeenCalledTimes(1);
  });

  it("지정 회원만 암호문을 열고, 키가 캐시된 뒤에도 타 계정·재가입·위조 요청은 열지 못한다", async () => {
    const { db, memberships, key, bind, unwrap } = fixture();
    const query = "privacy.open-fields.v1";
    const router = createHouseholdQueryRouter({ memberships, handlers: new Map([[query, privateFieldsQuery(db)]]) });
    const path = root + "/ledgerTransactions/expense";
    const fields = { amountInWon: sealField(key, householdId, path, "amountInWon", 3200) };
    const read = (principalUid: string, extra = {}) => router.execute({
      principalUid,
      request: { contractVersion: "household-query.v1", queryId: "read", query, householdId,
        payload: { items: [{ path, fields }], ...extra } },
    });
    await expect(read("unknown")).resolves.toMatchObject({ code: "FORBIDDEN" });
    await expect(read("another", { actingMemberId: memberId })).resolves.toMatchObject({ code: "FORBIDDEN_IDENTITY_FIELD" });
    expect(unwrap).not.toHaveBeenCalled();
    await expect(read(uid)).resolves.toMatchObject({ kind: "success", data: { items: [{ amountInWon: 3200 }] } });
    await expect(read("another")).resolves.toMatchObject({ code: "PRIVATE_DATA_UNAVAILABLE" });
    bind(uid, "replacement");
    await expect(read(uid)).resolves.toMatchObject({ code: "PRIVATE_DATA_UNAVAILABLE" });
    expect(unwrap).toHaveBeenCalledTimes(1);
  });

  it("편집 권한 확인 후에만 암호화된 완료 기록을 쓰고 재요청 때 같은 결과를 돌려준다", async () => {
    const { db, raw, memberships, bind, unwrap } = fixture();
    const command = "ledger.update-transaction.v1";
    const execute = vi.fn(async () => {
      if (usesDeviceKey(householdId)) throw new Error("device key required");
      return { amountInWon: 3200 };
    });
    const router = createHouseholdCommandRouter({
      memberships, handlers: new Map([[command, { requiresHouseholdWrite: true, execute }]]),
      hashes: new Sha256HouseholdCommandHashAdapter(), receipts: new FirebaseHouseholdCommandReceiptAdapter(db),
    });
    const edit = (principalUid: string, payload = {}) => router.execute({
      principalUid, requestedAt: "2026-01-01T00:00:00.000Z",
      request: { contractVersion: "household-command.v1", readModelVersion: "privateFieldsV1",
        commandId: "edit", idempotencyKey: "edit", command, householdId, payload },
    });
    bind(uid, memberId, ["household.read"]);
    await expect(edit(uid)).resolves.toMatchObject({ code: "HOUSEHOLD_FORBIDDEN" });
    await expect(edit("another", { principalUid: uid })).resolves.toMatchObject({ code: "FORBIDDEN_IDENTITY_FIELD" });
    expect(execute).not.toHaveBeenCalled();
    expect(unwrap).not.toHaveBeenCalled();
    bind(uid, memberId);
    const expected = { kind: "success", data: { amountInWon: 3200 } };
    await expect(edit(uid)).resolves.toMatchObject(expected);
    const receipts = raw.paths().filter(path => path.startsWith("commandReceipts/"));
    expect(receipts).toHaveLength(1);
    const stored = raw.document(receipts[0]);
    expect(stored).toMatchObject({ status: "completed", privateFieldsV1: { result: expect.any(String) } });
    expect(stored).not.toHaveProperty("result");
    await expect(edit(uid)).resolves.toMatchObject({ ...expected, replayed: true });
    expect(execute).toHaveBeenCalledTimes(1);
    await expect(edit("another", { memberId })).resolves.toMatchObject({ code: "COMMAND_FAILED" });
    expect(usesDeviceKey(householdId)).toBe(true);
  });
});
