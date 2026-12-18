import { deleteApp, initializeApp, type App } from "firebase-admin/app";
import { getFirestore, type Firestore } from "firebase-admin/firestore";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { principalClaimId } from "../../../src/adapters/firebase/access/firebasePrincipalMembershipClaim";
import { accessDevicePilot, DeviceRequestError } from "../../../src/adapters/firebase/privacy/devicePilotStore";
import { privacyFirestore } from "../../../src/adapters/firebase/privacy/householdPrivacy";
import { createSessionKey, openDevicePayload } from "../../../../web/src/platform/privacy/deviceKeys";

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
  const page = (after = "", device = first) => ({ ...visit, action: "page", devicePublicKey: device.publicKey, after });
  async function rejected(request: unknown, code: DeviceRequestError["code"]) {
    await expect(run(request)).rejects.toMatchObject({ code });
  }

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
