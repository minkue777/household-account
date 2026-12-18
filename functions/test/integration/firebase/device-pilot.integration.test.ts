import { deleteApp, initializeApp, type App } from "firebase-admin/app";
import { getFirestore, type Firestore } from "firebase-admin/firestore";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { principalClaimId } from "../../../src/adapters/firebase/access/firebasePrincipalMembershipClaim";
import { sealDevicePayload } from "../../../src/adapters/firebase/privacy/devicePilot";
import { accessDevicePilot, DeviceRequestError } from "../../../src/adapters/firebase/privacy/devicePilotStore";
import { privacyFirestore } from "../../../src/adapters/firebase/privacy/householdPrivacy";
import { createDeviceKey, openDevicePayload, recoverDeviceKey } from "../../../../web/src/platform/privacy/deviceKeys";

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
const status = { action: "status", householdId, memberId };
const visit = { ...status, action: "visit" };
const capabilities = ["household.read", "household.write"];
type Device = Awaited<ReturnType<typeof createDeviceKey>>;

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("기기 보호 시험 가구 등록·복구·마감 조회", () => {
  let app: App;
  let raw: Firestore;
  let db: Firestore;
  let first: Device;
  let second: Device;
  beforeAll(async () => {
    app = initializeApp({ projectId }, projectId);
    raw = getFirestore(app);
    [first, second] = await Promise.all([createDeviceKey(householdId), createDeviceKey(householdId)]);
  }, 30_000);
  afterAll(() => deleteApp(app));

  beforeEach(async () => {
    const cleared = await fetch(
      `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${projectId}/databases/(default)/documents`,
      { method: "DELETE" },
    );
    if (!cleared.ok) throw new Error("EMULATOR_RESET_FAILED");
    db = privacyFirestore(raw, { wrap: async () => "fixture", unwrap: async () => Buffer.alloc(32, 1) });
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
  const enroll = () => ({ ...status, action: "enroll", backup: first.backup });
  const page = (after = "") => ({ ...status, action: "page", keyId: first.backup.keyId, after });
  async function rejected(request: unknown, code: DeviceRequestError["code"]) {
    await expect(run(request)).rejects.toMatchObject({ code });
  }

  it("첫 등록과 동일 요청의 재전송은 한 번 저장하고, 다른 가족 기기가 코드로 복구한다", async () => {
    expect(await run(status)).toEqual({ action: "status", backup: null });
    expect(await run(visit)).toEqual({ action: "visit", householdId, keyId: null });
    await rejected(page(), "failed-precondition");
    const registration = await run(enroll());
    expect(registration).toEqual({ action: "enroll", keyId: first.backup.keyId });
    const before = await raw.doc(recovery).get();
    const registeredAt = (await raw.doc(root).get()).get("devicePilotKey.registeredAt");
    expect(registeredAt.toMillis()).toBeGreaterThan(0);
    expect(await run(enroll())).toEqual(registration);
    expect((await raw.doc(recovery).get()).updateTime?.isEqual(before.updateTime!)).toBe(true);
    expect(await run(visit)).toEqual({ action: "visit", householdId, keyId: first.backup.keyId });
    const house = (await raw.doc(root).get()).data()!;
    expect(house.encryptedHouseholdKey === "fixture").toBe(true);
    expect(Object.keys(house.devicePilotKey).sort()).toEqual(["keyId", "publicKey", "registeredAt"]);
    expect(house.devicePilotKey.registeredAt.isEqual(registeredAt)).toBe(true);
    expect(Object.keys(before.data()!).sort()).toEqual(["keyId", "publicKey", "recovery"]);
    expect(JSON.stringify([house, before.data()]).includes(first.code)).toBe(false);

    const result = await accessDevicePilot(db, "account-b", { ...status, memberId: "member-b" });
    if (result.action !== "status" || !result.backup) throw new Error("MISSING_BACKUP");
    const key = await recoverDeviceKey(householdId, result.backup, first.code);
    const sealed = sealDevicePayload(house.devicePilotKey, householdId, "verification", 123);
    expect(await openDevicePayload(key, householdId, "verification", sealed) === 123).toBe(true);
    await expect(recoverDeviceKey(householdId, result.backup, second.code)).rejects.toThrow("DEVICE_RECOVERY_FAILED");
  });

  it("서로 다른 동시 등록은 공개키와 복구본을 한 쌍만 확정하고 덮어쓰기를 거부한다", async () => {
    const attempts = await Promise.allSettled([
      run(enroll()),
      accessDevicePilot(db, "account-b", { ...enroll(), memberId: "member-b", backup: second.backup }),
    ]);
    expect(attempts.filter(item => item.status === "fulfilled")).toHaveLength(1);
    const failure = attempts.find(item => item.status === "rejected");
    expect(failure?.reason).toBeInstanceOf(DeviceRequestError);
    expect(failure?.reason.code).toBe("already-exists");
    const winner = attempts[0].status === "fulfilled" ? first : second;
    const result = await run(status);
    if (result.action !== "status" || !result.backup) throw new Error("MISSING_BACKUP");
    expect(result.backup.keyId === winner.backup.keyId).toBe(true);
    expect(result.backup.recovery.ciphertext === winner.backup.recovery.ciphertext).toBe(true);
    await rejected({ ...enroll(), backup: { ...winner.backup, recovery: { ...winner.backup.recovery,
      iv: Buffer.alloc(12, 9).toString("base64") } } }, "already-exists");
  }, 30_000);

  it("추가 속성, 잘못된 키·복구본과 경로는 저장 전에 거절한다", async () => {
    const { backup } = first;
    for (const request of [
      { ...status, householdId: "other/sub" }, { ...visit, memberId: ".." },
      { ...enroll(), code: "forbidden" }, { ...page(), limit: 100 },
      page("2026-02-30"), page("20261201"),
      ...[
        { ...backup, privateKey: "forbidden" }, { ...backup, keyId: second.backup.keyId },
        { ...backup, publicKey: "invalid" }, { ...backup, recovery: { ...backup.recovery, code: "forbidden" } },
        { ...backup, recovery: { ...backup.recovery, iv: "AAAA" } },
        { ...backup, recovery: { ...backup.recovery, ciphertext: "AAAA" } },
      ].map(value => ({ ...enroll(), backup: value })),
    ]) await rejected(request, "invalid-argument");
    expect((await raw.doc(recovery).get()).exists).toBe(false);
    expect((await raw.doc(root).get()).get("devicePilotKey")).toBeUndefined();
  });

  it("선정 취소·가구 삭제·남의 가구원·이전 계정 연결로 등록하거나 복구할 수 없다", async () => {
    await rejected({ ...enroll(), memberId: "member-b" }, "permission-denied");
    await rejected({ ...status, householdId: "other" }, "permission-denied");
    await expect(accessDevicePilot(db, "outsider", status)).rejects.toMatchObject({ code: "permission-denied" });
    await run(enroll());
    for (const [path, changes] of [
      ["operations/devicePrivacyPilot", { householdId: "other" }],
      [root, { devicePilot: false }], [root, { lifecycleState: "deleted" }],
      [claim, { householdId: "other" }], [binding, { status: "removed" }],
      [person, { linkedPrincipalUid: "former" }],
    ] as const) {
      const ref = raw.doc(path);
      const before = (await ref.get()).data()!;
      await ref.update(changes);
      await rejected(status, "permission-denied");
      await rejected(visit, "permission-denied");
      await rejected(page(), "permission-denied");
      await ref.set(before);
    }
  });

  it.each([claim, binding])("권한이 달라진 %s의 조회 및 변경 권한을 각각 재검사한다", async path => {
    await run(enroll());
    await raw.doc(path).update({ capabilities: ["household.read"] });
    expect((await run(status)).action).toBe("status");
    expect((await run(page())).action).toBe("page");
    await rejected(visit, "permission-denied");
    await rejected(enroll(), "permission-denied");
    await raw.doc(path).update({ capabilities: ["household.write"] });
    await rejected(status, "permission-denied");
    await rejected(page(), "permission-denied");
    await rejected(enroll(), "permission-denied");
  });

  it("마감 12일을 10+2일로 조회하며 다른 가구·잘못된 키·손상된 마감이 섞이지 않는다", async () => {
    await run(enroll());
    const { keyId } = first.backup;
    const dates = Array.from({ length: 12 }, (_, i) => `2026-12-${String(i + 1).padStart(2, "0")}`);
    const batch = raw.batch();
    for (const localDate of dates.slice().reverse()) {
      const sealed = sealDevicePayload(first.backup, householdId, `asset-closing:${localDate}`, { localDate, note: "a".repeat(4096) });
      batch.set(raw.doc(`${closings}/${localDate}`), { localDate, keyId, sealed: { ...sealed, unexpected: true } });
    }
    await batch.set(raw.doc("households/other/deviceAssetClosings/2026-11-30"), { localDate: "2026-11-30", keyId }).commit();
    const request = async (after = "") => {
      const result = await run(page(after));
      if (result.action !== "page") throw new Error("MISSING_PAGE");
      return result.rows;
    };
    const start = await request();
    const rest = await request(start[9].localDate);
    expect(start).toHaveLength(10);
    expect([...start, ...rest].map(row => row.localDate)).toEqual(dates);
    expect(Object.keys(start[0].sealed).sort()).toEqual(["ciphertext", "iv", "keyId", "version", "wrappedKey"]);
    const { version, ...envelope } = start[0].sealed;
    if (version !== 1) throw new Error("UNEXPECTED_CLOSING_VERSION");
    const payload = await openDevicePayload(first.key, householdId, `asset-closing:${dates[0]}`, { version, ...envelope });
    expect((payload as { localDate: string }).localDate === dates[0]).toBe(true);
    expect(await request(rest[1].localDate)).toEqual([]);
    await rejected({ ...page(), keyId: second.backup.keyId }, "failed-precondition");
    const ref = raw.doc(`${closings}/${dates[0]}`);
    const original = (await ref.get()).data()!;
    for (const changes of [
      { localDate: "2026-11-30" }, { keyId: second.backup.keyId },
      { "sealed.version": 2 }, { "sealed.keyId": second.backup.keyId }, { "sealed.wrappedKey": "AAAA" },
      { "sealed.iv": "AAAA" }, { "sealed.ciphertext": "AAAA" },
    ]) {
      await ref.update(changes);
      await rejected(page(), "failed-precondition");
      await ref.set(original);
    }
  });

  it("공개키와 복구본이 일치하지 않으면 임의로 새 키를 만들 수 없다", async () => {
    await run(enroll());
    await raw.doc(recovery).update({ keyId: second.backup.keyId });
    await rejected(status, "failed-precondition");
    await raw.doc(recovery).delete();
    await rejected(enroll(), "failed-precondition");
  });
});
