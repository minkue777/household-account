import { deleteApp, initializeApp, type App } from "firebase-admin/app";
import { getFirestore, type Firestore } from "firebase-admin/firestore";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { principalClaimId } from "../../../src/adapters/firebase/access/firebasePrincipalMembershipClaim";
import { accessDevicePilot, DeviceRequestError } from "../../../src/adapters/firebase/privacy/devicePilotStore";
import { privacyFirestore } from "../../../src/adapters/firebase/privacy/householdPrivacy";
import { createSessionKey, openDevicePayload } from "../../../../web/src/platform/privacy/deviceKeys";
import { createInboxReceiver } from "../../../../web/src/platform/privacy/deviceInbox";
import { processDeviceBatch } from "../../../../web/src/platform/privacy/deviceWorkFields";
import { receiveDeviceAnswer, withDeviceOperation } from "../../../src/bootstrap/deviceOperation";
import { createHash, randomBytes } from "node:crypto";

const projectId = "demo-household-device-pilot";
const householdId = "selected";
const root = `households/${householdId}`;
const recovery = `${root}/devicePrivacy/recovery`;
const closings = `${root}/deviceAssetClosings`;
const uid = "account-a";
const memberId = "member-a";
const claim = `principalMembershipClaims/${principalClaimId(uid)}`;
const binding = `${root}/memberships/${uid}`;
const person = `${root}/members/${memberId}`;
const visit = { action: "visit", householdId, memberId };
const authorize = { action: "authorize", householdId, memberId };
const capabilities = ["household.read", "household.write"];
type Device = Awaited<ReturnType<typeof createSessionKey>>;

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("가구 키를 사용하는 시험 가구의 방문 및 마감 조회", () => {
  let app: App;
  let raw: Firestore;
  let db: Firestore;
  let first: Device;
  let second: Device;
  beforeAll(async () => {
    app = initializeApp({ projectId }, projectId);
    raw = getFirestore(app);
    [first, second] = await Promise.all([createSessionKey(), createSessionKey()]);
  }, 30_000);
  afterAll(() => deleteApp(app));

  beforeEach(async () => {
    const cleared = await fetch(
      `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${projectId}/databases/(default)/documents`,
      { method: "DELETE" },
    );
    if (!cleared.ok) throw new Error("EMULATOR_RESET_FAILED");
    db = privacyFirestore(raw, { wrap: async () => { throw new Error("UNEXPECTED_KEY_CREATION"); },
      unwrap: async (id, wrapped) => {
        if (id !== householdId || wrapped !== "fixture") throw new Error("WRONG_KEY");
        return Buffer.alloc(32, 1);
      } });
    const batch = raw.batch();
    batch.set(raw.doc("operations/devicePrivacyPilot"), { version: 1, householdId });
    batch.set(raw.doc(root), {
      householdId, lifecycleState: "active", devicePilot: true, encryptionVersion: 1, encryptedHouseholdKey: "fixture",
    });
    for (const suffix of ["a", "b"]) {
      const principalUid = `account-${suffix}`;
      const member = { householdId, memberId: `member-${suffix}`, lifecycleState: "active" };
      const membership = { ...member, principalUid, status: "active", capabilities };
      batch.set(raw.doc(`${root}/members/${member.memberId}`), { ...member, linkedPrincipalUid: principalUid });
      batch.set(raw.doc(`${root}/memberships/${principalUid}`), membership);
      batch.set(raw.doc(`principalMembershipClaims/${principalClaimId(principalUid)}`), membership);
    }
    await batch.commit();
  });

  const run = (request: unknown) => accessDevicePilot(db, uid, request);
  it("전환 준비는 본인의 확인 문구만 한 번 받아 지문만 기록하고 전환 설정은 바꾸지 않는다", async () => {
    const key = await crypto.subtle.importKey("raw", new Uint8Array(32).fill(1), "HKDF", false, ["deriveKey"]);
    const receiver = await createInboxReceiver(key, householdId);
    const prepare = { action: "prepare", householdId, memberId, publicKey: receiver.publicKey };
    const challenge = await run(prepare);
    if (challenge.action !== "prepare") throw new Error();
    const { messageId, packet } = challenge;
    const body = JSON.parse(await receiver.open(messageId, packet));
    expect(body.slice(0, 3)).toEqual(["device-prepare-v1", householdId, messageId]);
    const confirm = { action: "confirm", householdId, memberId, messageId, proof: body[3] };
    await expect(run({ ...confirm, proof: "0".repeat(64) })).rejects.toMatchObject({ code: "failed-precondition" });
    await expect(accessDevicePilot(db, "account-b", { ...confirm, memberId: "member-b" })).rejects.toThrow();
    expect(await run(confirm)).toEqual({ action: "confirm", ready: true });
    await expect(run(confirm)).rejects.toThrow();
    const doc = (await raw.doc(root + "/deviceReadiness/" + uid).get()).data()!;
    expect(doc).toEqual({ memberId, keyHash: createHash("sha256").update(receiver.publicKey).digest("hex"),
      confirmedAt: expect.anything(), expiresAt: expect.anything() });
    expect(doc.expiresAt.toMillis() - doc.confirmedAt.toMillis()).toBe(7 * 86400_000);
    expect((await raw.doc("operations/devicePrivacyPilot").get()).data()).toEqual({ version: 1, householdId });
  });
  it("세션이 뒤바뀌거나 응답이 훼손되면 기기 요청 전체를 취소하고 교환 문서를 지운다", async () => {
    const key = await crypto.subtle.importKey("raw", new Uint8Array(32).fill(1), "HKDF", false, ["deriveKey"]);
    const receiver = await createInboxReceiver(key, householdId);
    const session = randomBytes(32).toString("hex");
    const ref = raw.doc(root + "/deviceWork/" + uid + "/sessions/" + session);
    const path = root + "/ledgerTransactions/unchanged";
    await db.doc(path).set({ householdId, amountInWon: 2000 });
    const original = (await raw.doc(path).get()).data();
    await raw.doc("operations/devicePrivacyPilot").update({ inboxReady: true, inboxPublicKey: receiver.publicKey });
    const failures: unknown[] = [];
    const seen = new Set<string>();
    vi.stubEnv("DEVICE_ONLY_HOUSEHOLD_ID", householdId);
    const stop = ref.onSnapshot(snap => {
      const item = snap.data();
      if (!item || item.answer || seen.has(item.messageId)) return;
      seen.add(item.messageId);
      void (async () => {
        const body = await receiver.open(item.messageId, item.packet);
        await expect(processDeviceBatch(key, householdId, "wrong-session", body)).rejects.toThrow();
        const answer = randomBytes(80).toString("base64url");
        await receiveDeviceAnswer(db, uid, { action: "answer", householdId, memberId, messageId: item.messageId, session, answer });
      })().catch(error => failures.push(error));
    });
    try {
      await expect(withDeviceOperation(db, uid, { householdId, deviceOperation: { session, memberId } },
        () => db.doc(path).update({ amountInWon: 4000 }))).rejects.toThrow();
      expect(seen.size).toBe(1);
      expect(failures).toEqual([]);
      expect((await raw.doc(path).get()).data()).toEqual(original);
      expect((await ref.get()).exists).toBe(false);
    } finally {
      stop();
      vi.unstubAllEnvs();
    }
  }, 30000);

  it("가구 키 조회 없이 실제 웹 기기가 기존 지출을 열고 수정 값을 같은 형식으로 저장한다", async () => {
    const master = new Uint8Array(32).fill(1);
    const key = await crypto.subtle.importKey("raw", master, "HKDF", false, ["deriveKey"]);
    const receiver = await createInboxReceiver(key, householdId);
    const session = randomBytes(32).toString("hex");
    const path = root + "/ledgerTransactions/entry";
    const initial = { householdId, amountInWon: 8750, merchant: "기존 가맹점", accountingDate: "2026-12-15" };
    await db.doc(path).set(initial);
    await raw.doc("operations/devicePrivacyPilot").update({ inboxReady: true, inboxPublicKey: receiver.publicKey });
    const kms = { wrap: vi.fn(async () => { throw new Error("WRAP"); }), unwrap: vi.fn(async () => { throw new Error("UNWRAP"); }) };
    const active = privacyFirestore(raw, kms);
    const ref = raw.doc(root + "/deviceWork/" + uid + "/sessions/" + session);
    const command = { householdId, deviceOperation: { memberId, session } };
    const handled = new Set<string>();
    const errors: string[] = [];
    vi.stubEnv("DEVICE_ONLY_HOUSEHOLD_ID", householdId);
    const stop = ref.onSnapshot(snapshot => {
      const data = snapshot.data();
      if (!data || data.answer || handled.has(data.messageId)) return;
      const { messageId, packet } = data;
      handled.add(messageId);
      void (async () => {
        expect(JSON.stringify(data)).not.toMatch(/8750|수정 가맹점|기존 가맹점/);
        const body = await receiver.open(messageId, packet);
        const aad = JSON.stringify(["device-work-v1", householdId, memberId, uid, session, messageId]);
        const answer = await processDeviceBatch(key, householdId, aad, body);
        const response = { action: "answer", householdId, memberId, messageId, session, answer };
        await expect(receiveDeviceAnswer(active, "outsider", response)).rejects.toMatchObject({ code: "permission-denied" });
        await receiveDeviceAnswer(active, uid, response);
      })().catch((err: Error) => errors.push(err.message));
    });
    try {
      const entry = active.doc(path);
      await expect(entry.get()).rejects.toThrow("PRIVATE_DEVICE_KEY_REQUIRED");
      await withDeviceOperation(active, uid, command, async request => {
        expect(request).toEqual({ householdId });
        await active.runTransaction(async tx => {
          const original = (await tx.get(entry)).data()!;
          expect(original).toEqual(initial);
          tx.update(entry, { merchant: "수정 가맹점", amountInWon: original.amountInWon + 250 });
        });
      });
      expect(errors).toEqual([]);
      expect(handled.size).toBe(2);
      expect((await ref.get()).exists).toBe(false);
      expect(kms.unwrap).not.toHaveBeenCalled();
      expect(kms.wrap).not.toHaveBeenCalled();
      expect((await raw.doc(path).get()).data()).not.toHaveProperty("merchant");
      await expect(withDeviceOperation(active, "outsider", command, async () => true)).rejects.toMatchObject({ code: "permission-denied" });
    } finally {
      stop();
      vi.unstubAllEnvs();
    }
    expect((await db.doc(path).get()).data()).toEqual({ ...initial, merchant: "수정 가맹점", amountInWon: 9000 });
  }, 40000);
  const page = (after = "", device = first) => ({ ...visit, action: "page", devicePublicKey: device.publicKey, after });
  async function rejected(request: unknown, code: DeviceRequestError["code"]) {
    await expect(run(request)).rejects.toMatchObject({ code });
  }

  it("수신함은 해당 가구의 저장 순서대로 미처리 봉투 10건만 권한을 재검사해서 전달한다", async () => {
    const request = { ...visit, action: "inbox" };
    const packet = { ephemeral: "temp", iv: "iv", ciphertext: "sealed" };
    await raw.doc("operations/devicePrivacyPilot").update({ inboxReady: true, inboxPublicKey: "A".repeat(43) });
    await rejected(request, "failed-precondition");
    vi.stubEnv("DEVICE_ONLY_HOUSEHOLD_ID", householdId);
    try {
      const batch = raw.batch();
      for (let i = 0; i < 13; i++) {
        const messageId = String(100 - i).padStart(64, "0");
        batch.set(raw.doc(root + "/deviceCaptureInbox/" + messageId), {
          messageId, householdId, packet, createdAt: new Date(i * 1000),
          status: i === 0 ? "applied" : "stored", fingerprint: "never-return",
        });
      }
      await batch.commit();
      await expect(run(request)).resolves.toEqual({ action: "inbox", rows: Array.from({ length: 10 }, (_, i) =>
        ({ messageId: String(99 - i).padStart(64, "0"), packet })) });
      await rejected({ ...request, memberId: "member-b" }, "permission-denied");
      await rejected({ ...request, limit: 100 }, "invalid-argument");
      await raw.doc(binding).update({ capabilities: ["household.read"] });
      await rejected(request, "permission-denied");
      await rejected({ ...visit, action: "settle" }, "permission-denied");
      await rejected({ ...visit, action: "apply", messageId: "0".repeat(64), body: "{}" }, "permission-denied");
    } finally { vi.unstubAllEnvs(); }
  });

  function closing(localDate: string) {
    return { localDate, calculatedAt: localDate + "T14:55:00.000Z", sourceCheckpoint: "fixture",
      assets: [{ assetId: "asset", type: "stock", lifecycleState: "active", currentBalance: 12345,
        ownerRef: { kind: "household" }, aggregateVersion: 1 }],
      ownerDisplayNames: { household: "가구" }, typeKeys: ["stock"] };
  }

  it("방문 시 등록 없이 정기지출 처리 결과만 표시하고 실패를 숨기지 않는다", async () => {
    vi.doMock("../../../src/config", () => ({ db, REGION: "asia-northeast3" }));
    try {
      const { syncDevicePrivacy } = await import("../../../src/bootstrap/firebaseDevicePrivacy");
      const recurring = await import("../../../src/operations/scheduling/recurringScheduledPages");
      const context = { auth: { uid } } as Parameters<typeof syncDevicePrivacy.run>[1];
      await expect(syncDevicePrivacy.run(visit, context)).resolves.toEqual({ action: "visit", settled: true });
      vi.spyOn(recurring, "settleRecurringOnDeviceVisit").mockRejectedValueOnce(new Error("INTERRUPTED"));
      await expect(syncDevicePrivacy.run(visit, context)).resolves.toEqual({ action: "visit", settled: false });
      await expect(syncDevicePrivacy.run(page(), context)).resolves.toEqual({ action: "page", rows: [] });
    } finally { vi.doUnmock("../../../src/config"); }
  });

  it("기기 읽기 권한만 확인할 때는 KMS, 정산, 이전 마감 조회를 실행하지 않는다", async () => {
    const unwrap = vi.fn(async (): Promise<Buffer> => { throw new Error("KMS_BLOCKED"); });
    const blocked = privacyFirestore(raw, { unwrap, wrap: async () => { throw new Error("KMS_BLOCKED"); } });
    await raw.doc(`${closings}/bad`).set({ closing: {} });
    await expect(accessDevicePilot(blocked, uid, authorize)).resolves.toEqual({ ...authorize, principalUid: uid });
    vi.doMock("../../../src/config", () => ({ db: blocked, REGION: "asia-northeast3" }));
    try {
      const { syncDevicePrivacy } = await import("../../../src/bootstrap/firebaseDevicePrivacy");
      const recurring = await import("../../../src/operations/scheduling/recurringScheduledPages");
      const settle = vi.spyOn(recurring, "settleRecurringOnDeviceVisit").mockClear();
      const context = { auth: { uid } } as Parameters<typeof syncDevicePrivacy.run>[1];
      await expect(syncDevicePrivacy.run(authorize, context)).resolves.toEqual({ ...authorize, principalUid: uid });
      expect(settle).not.toHaveBeenCalled();
      expect(unwrap).not.toHaveBeenCalled();
    } finally { vi.doUnmock("../../../src/config"); }
  });

  it("등록·복구, 잘못된 공개키, 경로, 날짜 및 지정 외 속성을 거부한다", async () => {
    for (const request of [
      { ...authorize, code: "unused" }, { ...authorize, principalUid: uid },
      { ...visit, action: "status" }, { ...visit, action: "enroll", backup: {} },
      { ...visit, householdId: "other/sub" }, { ...visit, memberId: ".." },
      { ...visit, devicePublicKey: first.publicKey }, { ...page(), limit: 100 },
      { ...visit, action: "page", after: "", keyId: first.keyId },
      { ...page(), devicePublicKey: "invalid" }, { ...page(), devicePublicKey: null },
      { ...page(), after: null }, page("2026-02-30"), page("20261201"),
    ]) await rejected(request, "invalid-argument");
  });

  it("선정 취소·가구 삭제·남의 가구원·이전 계정 연결로 접근할 수 없다", async () => {
    await rejected({ ...page(), memberId: "member-b" }, "permission-denied");
    await rejected({ ...visit, householdId: "other" }, "permission-denied");
    await expect(accessDevicePilot(db, "outsider", page())).rejects.toMatchObject({ code: "permission-denied" });
    for (const [path, changes] of [
      ["operations/devicePrivacyPilot", { householdId: "other" }],
      [root, { devicePilot: false }], [root, { lifecycleState: "deleted" }],
      [claim, { householdId: "other" }], [binding, { status: "removed" }],
      [person, { linkedPrincipalUid: "former" }],
    ] as const) {
      const ref = raw.doc(path);
      const before = (await ref.get()).data()!;
      await ref.update(changes);
      await rejected(visit, "permission-denied");
      await rejected(authorize, "permission-denied");
      await rejected(page(), "permission-denied");
      await ref.set(before);
    }
  });

  it.each([claim, binding])("권한이 달라진 %s의 조회 및 변경 권한을 각각 재검사한다", async path => {
    await raw.doc(path).update({ capabilities: ["household.read"] });
    expect((await run(authorize)).action).toBe("authorize");
    expect((await run(page())).action).toBe("page");
    await rejected(visit, "permission-denied");
    await raw.doc(path).update({ capabilities: ["household.write"] });
    await rejected(authorize, "permission-denied");
    await rejected(page(), "permission-denied");
    await rejected(visit, "permission-denied");
  });

  it("기존 가구 키로 저장한 12일을 10+2일로 열고 각 회원의 세션 키로만 봉인한다", async () => {
    const original = (await raw.doc(root).get()).data();
    const dates = Array.from({ length: 12 }, (_, i) => `2026-12-${String(i + 1).padStart(2, "0")}`);
    const batch = db.batch();
    for (const localDate of dates.slice().reverse()) {
      batch.set(db.doc(`${closings}/${localDate}`), { localDate, closing: closing(localDate) });
    }
    await batch.commit();
    await raw.doc("households/other/deviceAssetClosings/2026-11-30").set({ localDate: "2026-11-30" });
    const ref = raw.doc(`${closings}/${dates[0]}`);
    const stored = (await ref.get()).data();
    expect(stored).toEqual({ localDate: dates[0], privateFieldsV1: { closing: expect.any(String) } });
    const request = async (after = "") => {
      const result = await run(page(after));
      if (result.action !== "page") throw new Error("MISSING_PAGE");
      return result.rows;
    };
    await run(visit);
    const start = await request();
    const rest = await request(start[9].localDate);
    expect(start).toHaveLength(10);
    expect([...start, ...rest].map(row => row.localDate)).toEqual(dates);
    expect(await request(rest[1].localDate)).toEqual([]);
    expect(Object.keys(start[0]).sort()).toEqual(["localDate", "sealed"]);
    const { sealed } = start[0];
    expect(sealed.keyId).toBe(first.keyId);
    const purpose = "asset-closing:" + dates[0];
    await expect(openDevicePayload(first.key, householdId, purpose, sealed)).resolves.toEqual(closing(dates[0]));
    await expect(openDevicePayload(second.key, householdId, purpose, sealed)).rejects.toThrow("DEVICE_PAYLOAD_INVALID");
    const next = await accessDevicePilot(db, "account-b", { ...page("", second), memberId: "member-b" });
    if (next.action !== "page") throw new Error("MISSING_PAGE");
    await expect(openDevicePayload(second.key, householdId, purpose, next.rows[0].sealed)).resolves.toEqual(closing(dates[0]));
    expect((await ref.get()).data()).toEqual(stored);
    expect((await raw.doc(root).get()).data()).toEqual(original);
    expect((await raw.doc(recovery).get()).exists).toBe(false);
  });

  it("날짜·가구 불일치, 손상된 암호문, 평문 마감은 기기에 넘기지 않는다", async () => {
    const localDate = "2026-12-12";
    const ref = raw.doc(`${closings}/${localDate}`);
    const row = { localDate, closing: closing(localDate) };
    await db.doc(ref.path).set(row);
    const stored = (await ref.get()).data()!;
    for (const [wrong, expected] of [
      [{ ...stored, localDate: "2026-11-11" }, "failed-precondition"],
      [{ privateFieldsV1: stored.privateFieldsV1 }, "failed-precondition"],
      [{ ...stored, householdId: "other" }, "PRIVACY_HOUSEHOLD_MISMATCH"],
      [{ localDate, sealed: {} }, "failed-precondition"],
      [{ localDate, privateFieldsV1: { closing: "invalid" } }, "PRIVATE_FIELD_INVALID"],
      [row, "PRIVATE_FIELD_CONFLICT"],
    ] as const) {
      await ref.set(wrong);
      await expect(run(page())).rejects.toThrow(expected);
    }
    for (const wrong of [{ localDate: "2026-12-11" }, { householdId: "other" }, { assets: null }]) {
      await db.doc(ref.path).set({ localDate, closing: { ...row.closing, ...wrong } });
      await rejected(page(), "failed-precondition");
    }
  });
});
