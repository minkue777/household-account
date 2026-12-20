import { deleteApp, initializeApp, type App } from "firebase-admin/app";
import { FieldValue, getFirestore, Timestamp, type Firestore } from "firebase-admin/firestore";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { principalClaimId } from "../../../src/adapters/firebase/access/firebasePrincipalMembershipClaim";
import { submitDeviceCapture } from "../../../src/adapters/firebase/payment-capture/deviceCapture";
import { FirebaseCaptureMembershipResolver } from "../../../src/adapters/firebase/payment-capture/firebaseCaptureMembershipResolver";
import { openMap } from "../../../src/adapters/firebase/privacy/fieldCipher";
import { settleDeviceVisit } from "../../../src/operations/scheduling/deviceVisit";
import { FirebaseHouseholdCommandMembershipAdapter } from "../../../src/adapters/firebase/commands/firebaseHouseholdCommandInfrastructure";
import { runWithKmsAccount } from "../../../src/adapters/firebase/privacy/deviceOnly";
import { requestInvitation } from "../../../src/adapters/firebase/privacy/devicePairing";
import { accessDevicePilot, DeviceRequestError } from "../../../src/adapters/firebase/privacy/devicePilotStore";
import { privacyFirestore } from "../../../src/adapters/firebase/privacy/householdPrivacy";
import { createSessionKey, openDevicePayload } from "../../../../web/src/platform/privacy/deviceKeys";
import { createInboxReceiver } from "../../../../web/src/platform/privacy/deviceInbox";
import { processDeviceBatch } from "../../../../web/src/platform/privacy/deviceWorkFields";
import { receiveDeviceAnswer, withDeviceOperation } from "../../../src/bootstrap/deviceOperation";
import { createAccessHouseholdCommandHandlers } from "../../../src/bootstrap/commands/accessHouseholdCommandHandlers";
import { createHouseholdQueryRouter } from "../../../src/bootstrap/queries/householdQueryRouter";
import { privateFieldsQuery } from "../../../src/bootstrap/queries/privateFieldsQuery";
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
  it("기기에서 예산을 제외하고 분류를 준비한 뒤 접속 없이 승인 한 건을 암호화하고 알림을 보낸다", async () => {
    const secret = Buffer.alloc(32, 1);
    const key = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"]);
    const receiver = await createInboxReceiver(key, householdId);
    const session = randomBytes(32).toString("hex");
    const catalog = root + "/categoryCatalog/current";
    const rule = root + "/merchantRules/cafe";
    await db.doc(catalog).set({ householdId, schemaVersion: 1, catalogVersion: 1, defaultCategoryId: "food",
      categories: [{ categoryId: "food", name: "식비", color: "#337755", state: "active", version: 1, sortOrder: 0,
        budgetInWon: 150000 }] });
    await db.doc(rule).set({ householdId, keyword: "합성", priority: 1, matchType: "contains",
      mapping: { categoryId: "food", merchant: "분류한 상점", memo: "자동 메모" } });
    const claim = root + "/merchantRuleClaims/cafe";
    const balance = root + "/localCurrencyBalances/gyeonggi";
    await db.doc(claim).set({ token: "합성", kind: "contains" });
    await db.doc(root + "/merchantRules/legacy").set({ keyword: "기존", matchType: "exact",
      mapping: { categoryId: "food", memo: null } });
    await db.doc(balance).set({ householdId, balanceVersion: 2, balanceInWon: 35000,
      balanceId: `local-currency-balance:v2:${encodeURIComponent(householdId)}:gyeonggi`, localCurrencyType: "gyeonggi",
      observedAt: "2026-01-01T01:00:00Z", updatedAt: Timestamp.fromMillis(Date.parse("2026-01-01T01:01:00Z")) });
    const originalBalance = await raw.doc(balance).get();
    await raw.doc(root + "/registeredCards/test").set({ householdId, ownerMemberId: memberId,
      companyLabel: "국민", lastFour: "1234" });
    await raw.doc(root + "/notificationRecipientPreferences/" + memberId).set({
      androidCardRecipients: { "국민:1234": "member-b" },
    });
    await raw.doc("operations/devicePrivacyPilot").update({ inboxReady: true, inboxPublicKey: receiver.publicKey });
    const deny = vi.fn(async (): Promise<never> => { throw new Error("NO_KMS"); });
    const isolated = privacyFirestore(raw, { wrap: deny, unwrap: deny });
    const handled = new Set<string>();
    vi.stubEnv("DEVICE_ONLY_HOUSEHOLD_ID", householdId);
    const stop = raw.doc(root + "/deviceWork/" + uid + "/sessions/" + session).onSnapshot(async snapshot => {
      const work = snapshot.data();
      if (!work || work.answer || handled.has(work.messageId)) return;
      const { messageId, packet } = work;
      handled.add(messageId);
      const aad = JSON.stringify(["device-work-v1", householdId, memberId, uid, session, messageId]);
      const answer = await processDeviceBatch(key, householdId, aad, await receiver.open(messageId, packet));
      await receiveDeviceAnswer(isolated, uid, { action: "answer", householdId, memberId, messageId, session, answer });
    });
    try {
      await expect(withDeviceOperation(isolated, uid, { householdId, deviceOperation: { memberId, session } },
        () => settleDeviceVisit(isolated, householdId, new Date("2026-12-12T00:30:00Z"), 1))).resolves.toBe(true);
      stop();
      expect((await raw.doc(claim).get()).data()).toMatchObject({ householdId, token: "합성", publicRuleVersion: 1 });
      const storedBalance = (await raw.doc(balance).get()).data()!;
      expect(storedBalance).toEqual(originalBalance.data());
      expect(storedBalance.balanceVersion).toBe(2);
      expect(storedBalance).not.toHaveProperty("balanceInWon");
      expect(openMap(secret, householdId, balance, storedBalance.privateFieldsV1)).toMatchObject({ balanceInWon: 35000 });
      const display = (await raw.doc(catalog).get()).data()!;
      expect(display.categoryOptions[0]).not.toHaveProperty("budgetInWon");
      expect(openMap(secret, householdId, catalog, display.privateFieldsV1)).toMatchObject({
        categories: [{ categoryId: "food", budgetInWon: 150000 }],
      });
      expect((await raw.doc(rule).get()).get("keyword")).toBe("합성");
      const member = await new FirebaseCaptureMembershipResolver(isolated).resolve(uid);
      if (member.kind !== "active" || !member.membershipGeneration) throw new Error("FIXTURE_MEMBERSHIP_REQUIRED");
      const rawPayloadHash = "sha256:" + createHash("sha256").update("test-approval").digest("hex");
      const notify = vi.fn(async () => {});
      const submit = () => submitDeviceCapture(isolated, {
        actor: { principalId: uid, householdId, actingMemberId: memberId, membershipGeneration: member.membershipGeneration,
          capabilities: ["paymentCapture:submit"] },
        rootIdempotencyKey: "test-approval", verifiedRawPayloadHash: rawPayloadHash,
        envelope: { contractVersion: "capture-envelope.v1", observationId: "test-approval",
          observedAt: new Date().toISOString(), rawPayloadHash, originChannel: "android-notification",
          parser: { parserId: "fixture", parserVersion: "1" },
          sourceEvidence: { kind: "android-registered-package", sourceType: "test", packageName: "example.app", registryVersion: "1" },
          paymentObservation: { branchId: "test-approval", observationType: "approval", amountInWon: 1234, zoneId: "Asia/Seoul",
            occurredLocalDate: "2026-12-12", occurredLocalTime: "09:30", merchantEvidence: { rawCandidate: "합성 카페" },
            cardEvidence: { companyLabel: "국민", maskedToken: "1234" } } },
      }, undefined, notify);
      expect(await submit()).toBe("queued");
      expect(await submit()).toBe("duplicate");
      expect(notify).toHaveBeenCalledTimes(1);
      for (const collection of ["deviceCaptureInbox", "deviceCaptureDedup", "captureSubmissionReceipts"]) {
        expect((await raw.collection(root + "/" + collection).get()).empty).toBe(true);
      }
      const entries = await raw.collection(root + "/ledgerTransactions").get();
      expect(entries.size).toBe(1);
      const entry = entries.docs[0];
      expect(entry.get("amountInWon")).toBeUndefined();
      expect(openMap(secret, householdId, entry.ref.path, entry.get("privateFieldsV1"))).toMatchObject({
        amountInWon: 1234, merchant: "분류한 상점", categoryId: "food", memo: "자동 메모",
      });
      const incoming = { action: "inbox", householdId, memberId, quickEdit: true };
      const empty = { action: "inbox", rows: [] };
      await expect(accessDevicePilot(isolated, "account-b", { ...incoming, memberId: "member-b" })).resolves.toEqual(empty);
      const receive = () => accessDevicePilot(isolated, uid, incoming);
      const screens = await Promise.all([receive(), receive()]);
      expect(screens).toEqual(expect.arrayContaining([empty, { ...empty, quickEditIds: [entry.id] }]));
      await expect(receive()).resolves.toEqual(empty);
      await expect(accessDevicePilot(isolated, uid, {
        action: "settle", householdId, memberId, notificationsOnly: true, captureFieldVersion: 1,
      })).resolves.toMatchObject({ action: "settle", notificationsOnly: true });
      const observedAt = new Date().toISOString();
      const combinedHash = "sha256:" + createHash("sha256").update("combined").digest("hex");
      const combined = () => submitDeviceCapture(isolated, {
        actor: { principalId: uid, householdId, actingMemberId: memberId, membershipGeneration: member.membershipGeneration,
          capabilities: ["paymentCapture:submit"] },
        rootIdempotencyKey: "combined", verifiedRawPayloadHash: combinedHash,
        envelope: { contractVersion: "capture-envelope.v1", observationId: "combined",
          observedAt, rawPayloadHash: combinedHash, originChannel: "android-notification",
          parser: { parserId: "fixture", parserVersion: "1" },
          sourceEvidence: { kind: "android-registered-package", sourceType: "test", packageName: "example.app", registryVersion: "1" },
          paymentObservation: { branchId: "combined-approval", observationType: "approval", amountInWon: 1500, zoneId: "Asia/Seoul",
            occurredLocalDate: "2026-12-12", occurredLocalTime: "09:31", merchantEvidence: { rawCandidate: "합성 카페" },
            cardEvidence: { companyLabel: "국민", maskedToken: "1234" } },
          balanceObservation: { branchId: "combined-balance", currencyType: "gyeonggi", balanceInWon: 33500, observedAt } },
      }, undefined, notify);
      await expect(Promise.all([combined(), combined()])).resolves.toEqual(expect.arrayContaining(["queued", "duplicate"]));
      expect((await raw.collection(root + "/ledgerTransactions").get()).size).toBe(2);
      const branchReceipt = createHash("sha256").update(householdId + "\0combined-approval").digest("hex");
      expect((await raw.doc("commandReceipts/payment-capture-ledger/receipts/" + branchReceipt).get()).data())
        .toMatchObject({ householdId, status: "completed", deviceReceipt: { fingerprint: combinedHash } });
      const after = await raw.doc(balance).get();
      expect(after.updateTime).toEqual(originalBalance.updateTime);
      expect(after.data()).toEqual(originalBalance.data());
      expect((await raw.collection(root + "/balanceObservationReceipts").get()).empty).toBe(true);
      expect((await raw.collection("balances").get()).empty).toBe(true);
      await expect(receive()).resolves.toEqual({ ...empty, quickEditIds: [expect.any(String)] });
      await expect(receive()).resolves.toEqual(empty);
      expect((await raw.collection(root + "/deviceCaptureInbox").get()).empty).toBe(true);
      expect(notify).toHaveBeenCalledTimes(2);
      expect(deny).not.toHaveBeenCalled();
    } finally { stop(); vi.unstubAllEnvs(); }
  }, 30000);

  it("기기가 닫힌 동안 잔액 단독·중복·지연 알림은 영수증과 재처리 신호도 남기지 않는다", async () => {
    const key = Buffer.alloc(32, 1);
    const receiver = await createInboxReceiver(await crypto.subtle.importKey("raw", key, "HKDF", false, ["deriveKey"]), householdId);
    await raw.doc("operations/devicePrivacyPilot").update({
      inboxReady: true, inboxPublicKey: receiver.publicKey, publicClassificationReady: true,
    });
    const deny = vi.fn(async (): Promise<never> => { throw new Error("NO_KMS"); });
    const isolated = privacyFirestore(raw, { wrap: deny, unwrap: deny });
    const member = await new FirebaseCaptureMembershipResolver(isolated).resolve(uid);
    if (member.kind !== "active" || !member.membershipGeneration) throw new Error("FIXTURE_MEMBERSHIP_REQUIRED");
    const send = (observationId: string, observedAt: string, balanceInWon: number) => {
      const rawPayloadHash = "sha256:" + createHash("sha256").update(observationId).digest("hex");
      return submitDeviceCapture(isolated, {
        actor: { principalId: uid, householdId, actingMemberId: memberId, membershipGeneration: member.membershipGeneration,
          capabilities: ["paymentCapture:submit"] },
        rootIdempotencyKey: observationId, verifiedRawPayloadHash: rawPayloadHash,
        envelope: { contractVersion: "capture-envelope.v1", observationId, observedAt, rawPayloadHash,
          originChannel: "android-notification", parser: { parserId: "fixture", parserVersion: "1" },
          sourceEvidence: { kind: "android-registered-package", sourceType: "test", packageName: "example.app", registryVersion: "1" },
          balanceObservation: { branchId: observationId, currencyType: "gyeonggi", balanceInWon, observedAt } },
      });
    };
    vi.stubEnv("DEVICE_ONLY_HOUSEHOLD_ID", householdId);
    try {
      const early = new Date(Date.now() - 86400000).toISOString();
      const latest = new Date().toISOString();
      expect(await send("first", early, 99000)).toBe("balance-only");
      expect(await send("second", latest, 91000)).toBe("balance-only");
      expect(await send("second", latest, 91000)).toBe("balance-only");
      expect(await send("older", early, 97000)).toBe("balance-only");
      for (const collection of ["localCurrencyBalances", "balanceObservationReceipts", "deviceCaptureInbox",
        "captureSubmissionReceipts", "deviceCaptureDedup", "deviceSignals", "ledgerTransactions", "homePreferences"]) {
        expect((await raw.collection(root + "/" + collection).get()).empty, collection).toBe(true);
      }
      expect((await raw.collection("balances").get()).empty).toBe(true);
      await expect(accessDevicePilot(isolated, uid, { action: "inbox", householdId, memberId }))
        .resolves.toEqual({ action: "inbox", rows: [] });
      await raw.doc(binding).update({ capabilities: ["household.read"] });
      await expect(send("unauthorized", latest, 10000)).rejects.toThrow();
      expect(deny).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });
  describe("기기 간 5분 연결", () => {
    const connect = (step: string, args: Record<string, unknown> = {}, side = "a") =>
      accessDevicePilot(db, "account-" + side, { action: "pair", householdId, memberId: "member-" + side, step, ...args });
    const pairs = () => raw.collection(root + "/devicePairings");
    const issueCode = async (step: "issue" | "invite") => {
      const result = await connect(step);
      if (result.action !== "pair" || result.step !== step) throw new Error();
      expect(result.code).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
      const [doc] = (await pairs().get()).docs;
      const data = doc.data();
      expect(JSON.stringify(data)).not.toContain(result.code);
      expect(data.expiresAt.toMillis() - data.issuedAt.toMillis()).toBe(300000);
      expect(result.expiresAt).toBe(data.expiresAt.toDate().toISOString());
      return result;
    };
    const issue = async () => (await issueCode("issue")).code;
    beforeEach(() => {
      vi.stubEnv("DEVICE_ONLY_HOUSEHOLD_ID", householdId);
      const noKey = async () => { throw new Error("KMS_MUST_NOT_RUN"); };
      db = privacyFirestore(raw, { wrap: noKey, unwrap: noKey });
    });
    afterEach(() => { vi.unstubAllEnvs(); });

    describe("새 가구원 초대", () => {
      const principalUid = "account-c";
      const memberName = "하늘";
      const email = "applicant@example.test";
      const apply = (code: string, applicant = principalUid, name = memberName) =>
        requestInvitation(db, applicant, { action: "invitation", code, memberName: name }, email);
      const join = (invitationCode: string, commandId: string, applicant = principalUid, name = memberName) => {
        const command = "access.join-household-as-self.v1";
        return createAccessHouseholdCommandHandlers(db).get(command)!.execute({
          principalUid: applicant, requestedAt: new Date().toISOString(),
          envelope: { contractVersion: "household-command.v1", command, commandId, idempotencyKey: commandId,
            payload: { invitationCode, memberName: name } },
        });
      };
      const unavailable = { code: "INVITATION_EXPIRED_OR_USED" };
      const denied = { code: "permission-denied" };
      beforeEach(async () => {
        await raw.doc(root).update({ name: "테스트네" });
      });

      it("기존 연결 코드와 잘못된 신청을 거부하고, 먼저 신청한 계정만 발급자에게 표시한다", async () => {
        await expect(apply(await issue())).rejects.toMatchObject({ code: "failed-precondition" });
        const { code, expiresAt } = await issueCode("invite");
        await expect(apply("invalid")).rejects.toMatchObject({ code: "invalid-argument" });
        await expect(apply(code, "account-b")).rejects.toMatchObject(denied);
        await expect(apply(code, principalUid, "  ")).rejects.toMatchObject({ code: "invalid-argument" });
        await expect(requestInvitation(db, principalUid, { action: "invitation", code, memberName, email }))
          .rejects.toMatchObject({ code: "invalid-argument" });
        const pending = { action: "invitation", state: "pending", expiresAt };
        await expect(apply(code)).resolves.toEqual(pending);
        await expect(apply(code)).resolves.toEqual(pending);
        await expect(apply(code, "account-d")).rejects.toMatchObject(denied);
        await expect(connect("claim", { code, devicePublicKey: first.publicKey }, "b")).rejects.toMatchObject(denied);
        await expect(connect("poll", { code }, "b")).rejects.toMatchObject(denied);
        await expect(connect("approve", { code, principalUid }, "b")).rejects.toMatchObject(denied);
        await expect(connect("approve", { code, principalUid: "account-d" })).rejects.toMatchObject(denied);
        await expect(connect("poll", { code })).resolves.toEqual({
          action: "pair", step: "poll", target: null, applicant: { principalUid, memberName, email },
        });
      });

      it("기기 전용 가구에 남아 있는 일반 초대 코드로 승인을 건너뛸 수 없다", async () => {
        const code = "ABCDEFGH";
        const hash = createHash("sha256").update(code).digest("hex");
        const invitation = raw.doc("householdInvitations/" + hash);
        await invitation.set({ householdId, status: "issued", expiresAt: Timestamp.fromMillis(Date.now() + 300000) });
        await expect(join(code, "legacy")).rejects.toMatchObject(unavailable);
        expect((await invitation.get()).get("status")).toBe("issued");
        expect((await raw.doc(root + "/memberships/" + principalUid).get()).exists).toBe(false);
      });

      it("발급자가 승인한 계정과 이름으로만 가입하고 그 회원만 기기 키를 등록한다", async () => {
        const original = (await raw.doc(root).get()).data();
        const { code, expiresAt } = await issueCode("invite");
        await apply(code);
        await expect(join(code, "before-approval")).rejects.toMatchObject(unavailable);
        await connect("approve", { code, principalUid });
        await expect(connect("poll", { code })).resolves.toEqual({ action: "pair", step: "poll", target: null });
        await expect(apply(code)).resolves.toEqual({ action: "invitation", state: "approved", expiresAt });
        await expect(apply(code, principalUid, "다른 이름")).rejects.toMatchObject(denied);
        await expect(join(code, "other-account", "account-d")).rejects.toMatchObject(unavailable);
        await expect(join(code, "other-name", principalUid, "다른 이름")).rejects.toMatchObject(unavailable);
        expect((await raw.collection(root + "/memberships").get()).size).toBe(2);

        const joined = await join(code, "approved") as { householdId: string; memberId: string };
        expect(joined).toEqual({ householdId, memberId: expect.any(String) });
        expect((await raw.doc(root).get()).data()).toEqual(original);
        await expect(join(code, "approved")).resolves.toEqual(joined);
        expect((await raw.doc(root + "/members/" + joined.memberId).get()).data())
          .toMatchObject({ linkedPrincipalUid: principalUid, displayName: memberName });
        await expect(join(code, "reused", "account-d")).rejects.toMatchObject(unavailable);
        await expect(connect("claim", { code, devicePublicKey: first.publicKey }, "b")).rejects.toMatchObject(denied);
        const devicePublicKey = second.publicKey;
        await expect(accessDevicePilot(db, principalUid, { action: "pair", step: "claim", ...joined, code, devicePublicKey }))
          .resolves.toEqual({ action: "pair", step: "claim" });
        await expect(connect("poll", { code })).resolves.toEqual({
          action: "pair", step: "poll", target: { principalUid, memberId: joined.memberId, devicePublicKey, keyId: second.keyId },
        });
      });

      it.each(["재발급", "취소", "만료"])("%s 후에는 승인된 신청도 이전 코드로 가입할 수 없다", async reason => {
        const { code } = await issueCode("invite");
        await apply(code);
        await connect("approve", { code, principalUid });
        if (reason === "재발급") await issueCode("invite");
        else if (reason === "취소") await connect("cancel", { code });
        else {
          const now = Date.now();
          await (await pairs().get()).docs[0].ref.update({
            issuedAt: Timestamp.fromMillis(now - 300000), expiresAt: Timestamp.fromMillis(now),
          });
        }
        await expect(apply(code)).rejects.toMatchObject({ code: "failed-precondition" });
        await expect(join(code, "revoked")).rejects.toMatchObject(unavailable);
        expect((await raw.doc(root + "/memberships/" + principalUid).get()).exists).toBe(false);
      });

      it("승인 이후에도 가입 시점에 발급자의 현재 권한을 확인한다", async () => {
        const { code } = await issueCode("invite");
        await apply(code);
        await connect("approve", { code, principalUid });
        await raw.doc(binding).update({ capabilities: ["household.read"] });
        await expect(apply(code)).rejects.toMatchObject(denied);
        await expect(join(code, "issuer-revoked")).rejects.toMatchObject(denied);
        expect((await raw.doc(root + "/memberships/" + principalUid).get()).exists).toBe(false);
      });
    });

    it.each(["a", "b"])("기존 기기에서 회원 %s의 최초 공개키로 보낸 봉투만 한 번 중계한다", async side => {
      const code = await issue();
      const target = { principalUid: "account-" + side, memberId: "member-" + side,
        devicePublicKey: second.publicKey, keyId: second.keyId };
      const receive = { code, keyId: second.keyId };
      const send = { ...receive, wrappedKey: randomBytes(384).toString("base64") };
      await expect(connect("poll", { code })).resolves.toEqual({ action: "pair", step: "poll", target: null });
      await expect(connect("claim", { code, devicePublicKey: target.devicePublicKey }, side))
        .resolves.toEqual({ action: "pair", step: "claim" });
      await expect(connect("claim", { code, devicePublicKey: first.publicKey }, side)).rejects.toThrow();
      await expect(connect("poll", { code })).resolves.toEqual({ action: "pair", step: "poll", target });
      await expect(connect("receive", receive, side)).resolves.toEqual({ action: "pair", step: "receive", wrappedKey: null });
      await expect(connect("send", { ...send, keyId: first.keyId })).rejects.toThrow();
      await expect(connect("send", send)).resolves.toEqual({ action: "pair", step: "send" });
      await expect(connect("send", send)).rejects.toThrow();
      await expect(connect("receive", { code, keyId: first.keyId }, side)).rejects.toThrow();
      expect(JSON.stringify((await pairs().get()).docs[0].data())).not.toContain(code);
      await expect(connect("receive", receive, side)).resolves.toEqual({ action: "pair", step: "receive", wrappedKey: send.wrappedKey });
      expect((await pairs().get()).empty).toBe(true);
      await expect(connect("receive", receive, side)).rejects.toThrow();
    });

    it("다른 가구와 역할, 바꿔친 키 및 추가 필드를 거부한다", async () => {
      const code = await issue();
      const request = { code, devicePublicKey: first.publicKey };
      const send = { code, keyId: first.keyId, wrappedKey: randomBytes(384).toString("base64") };
      await expect(connect("claim", { ...request, householdId: "other" }, "b")).rejects.toThrow();
      await expect(connect("claim", { ...request, memberId }, "b")).rejects.toThrow();
      await expect(connect("claim", { ...request, devicePublicKey: "invalid" })).rejects.toThrow();
      await expect(connect("claim", { ...request, backup: "extra" })).rejects.toThrow();
      await connect("claim", request, "b");
      await expect(connect("poll", { code }, "b")).rejects.toThrow();
      await expect(connect("cancel", { code }, "b")).rejects.toThrow();
      await expect(connect("send", send, "b")).rejects.toThrow();
      await expect(connect("send", { ...send, wrappedKey: randomBytes(32).toString("base64") })).rejects.toThrow();
      await connect("send", send);
      await expect(connect("receive", { code, keyId: first.keyId })).rejects.toThrow();
      await expect(connect("cancel", { code })).resolves.toEqual({ action: "pair", step: "cancel" });
      expect((await pairs().get()).empty).toBe(true);
    });

    it("재발급 직후 이전 코드를 거부하며 TTL 삭제 전에도 5분을 넘긴 봉투는 회수할 수 없다", async () => {
      const old = await issue();
      const code = await issue();
      expect((await pairs().get()).size).toBe(1);
      await expect(connect("claim", { code: old, devicePublicKey: first.publicKey }, "b")).rejects.toThrow();
      await connect("claim", { code, devicePublicKey: first.publicKey }, "b");
      await connect("send", { code, keyId: first.keyId, wrappedKey: randomBytes(384).toString("base64") });
      const now = Date.now();
      await (await pairs().get()).docs[0].ref.update({
        issuedAt: Timestamp.fromMillis(now - 300000), expiresAt: Timestamp.fromMillis(now),
      });
      await expect(connect("receive", { code, keyId: first.keyId }, "b")).rejects.toMatchObject({ code: "failed-precondition" });
    });

    it("상대가 나가거나 같은 ID로 재가입한 뒤에는 보내거나 수령할 수 없다", async () => {
      const code = await issue();
      await connect("claim", { code, devicePublicKey: second.publicKey }, "b");
      const peer = raw.doc(root + "/memberships/account-b");
      await peer.update({ capabilities: ["household.read"] });
      const send = { code, keyId: second.keyId, wrappedKey: randomBytes(384).toString("base64") };
      await expect(connect("poll", { code })).rejects.toMatchObject({ code: "permission-denied" });
      await expect(connect("send", send)).rejects.toMatchObject({ code: "permission-denied" });
      await peer.update({ capabilities });
      await connect("send", send);
      const sender = raw.doc(claim);
      const prior = (await sender.get()).data()!;
      await sender.delete();
      const receive = { code, keyId: second.keyId };
      await expect(connect("receive", receive, "b")).rejects.toMatchObject({ code: "permission-denied" });
      await sender.create(prior);
      await expect(connect("receive", receive, "b")).rejects.toMatchObject({ code: "permission-denied" });
    });
  });
  it("처음 전달한 키는 같은 가구원과 로그인 세션에서만 열리며 기존 알림 공개키를 재현한다", async () => {
    const original = (await raw.doc(root).get()).data();
    await raw.doc("operations/devicePrivacyPilot").update({ enabledAt: (await raw.doc(binding).get()).createTime! });
    await expect(run(visit)).resolves.toEqual({ action: "visit", householdId, autoEnroll: true });
    const result = await run({ action: "enroll", householdId, memberId, devicePublicKey: first.publicKey });
    if (result.action !== "enroll") throw new Error();
    expect(result).toEqual({ action: "enroll", householdId, memberId, principalUid: uid, keyId: first.keyId,
      wrappedKey: expect.any(String) });
    const open = (device = first, login = uid, member = memberId, house = householdId) => {
      const label = new TextEncoder().encode(JSON.stringify(["household-enroll-v1", house, login, member, first.keyId]));
      return crypto.subtle.unwrapKey("raw", Buffer.from(result.wrappedKey, "base64"), device.key,
        { name: "RSA-OAEP", label }, "HKDF", false, ["deriveKey"]);
    };
    const enrolled = await open();
    const expected = await crypto.subtle.importKey("raw", new Uint8Array(32).fill(1), "HKDF", false, ["deriveKey"]);
    expect((await createInboxReceiver(enrolled, householdId)).publicKey)
      .toEqual((await createInboxReceiver(expected, householdId)).publicKey);
    await expect(open(second)).rejects.toThrow();
    await expect(open(first, "account-b")).rejects.toThrow();
    await expect(open(first, uid, "member-b")).rejects.toThrow();
    await expect(open(first, uid, memberId, "other")).rejects.toThrow();
    expect((await raw.doc(root).get()).data()).toEqual(original);
    expect((await raw.collection(root + "/deviceReadiness").get()).empty).toBe(true);
  });

  it("이전 회원만 등록하며 전환 준비 후에는 초기·캐시 인스턴스 모두 최초 전달을 차단한다", async () => {
    const config = raw.doc("operations/devicePrivacyPilot");
    const enroll = { action: "enroll", householdId, memberId, devicePublicKey: first.publicKey };
    const unwrap = vi.fn(async () => Buffer.alloc(32, 1));
    const cold = privacyFirestore(raw, { unwrap, wrap: async () => { throw new Error(); } });
    async function denied() {
      await expect(run(visit)).resolves.toEqual({ action: "visit", householdId });
      await rejected(enroll, "failed-precondition");
      await expect(accessDevicePilot(cold, uid, enroll)).rejects.toMatchObject({ code: "failed-precondition" });
      expect(unwrap).not.toHaveBeenCalled();
    }
    await denied();
    const enabledAt = (await raw.doc(binding).get()).createTime!;
    for (const date of ["2026-01-01", Timestamp.fromMillis(enabledAt.toMillis() - 1), Timestamp.fromMillis(Date.now() + 86400000)]) {
      await config.update({ enabledAt: date });
      await denied();
    }
    await config.update({ enabledAt });
    await expect(run(enroll)).resolves.toMatchObject({ action: "enroll" });
    await config.update({ inboxReady: true });
    await denied();
    await config.update({ inboxReady: false });
    vi.stubEnv("DEVICE_ONLY_HOUSEHOLD_ID", householdId);
    try { await denied(); } finally { vi.unstubAllEnvs(); }
    const prior = (await raw.doc(binding).get()).data()!;
    await raw.doc(binding).delete();
    await raw.doc(binding).create(prior);
    await denied();
  });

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

  it("방문 시 등록 없이 정산 결과와 등록 가능 여부만 안내하고 별도 등록 요청에서만 키를 감싼다", async () => {
    vi.doMock("../../../src/config", () => ({ db, REGION: "asia-northeast3" }));
    const verifyIdToken = vi.fn().mockResolvedValue({ uid, firebase: { sign_in_provider: "custom" } });
    vi.doMock("firebase-admin/auth", () => ({ getAuth: () => ({ verifyIdToken }) }));
    try {
      const { syncDevicePrivacy } = await import("../../../src/bootstrap/firebaseDevicePrivacy");
      const recurring = await import("../../../src/operations/scheduling/recurringScheduledPages");
      const context = { auth: { uid, rawToken: "session" } } as Parameters<typeof syncDevicePrivacy.run>[1];
      await expect(syncDevicePrivacy.run(visit, context)).resolves.toEqual({ action: "visit", settled: true });
      vi.spyOn(recurring, "settleRecurringOnDeviceVisit").mockRejectedValueOnce(new Error("INTERRUPTED"));
      await expect(syncDevicePrivacy.run(visit, context)).resolves.toEqual({ action: "visit", settled: false });
      await expect(syncDevicePrivacy.run(page(), context)).resolves.toEqual({ action: "page", rows: [] });
      await raw.doc("operations/devicePrivacyPilot").update({ enabledAt: (await raw.doc(binding).get()).createTime! });
      await expect(syncDevicePrivacy.run(visit, context)).resolves.toEqual({ action: "visit", settled: true, autoEnroll: true });
      expect(verifyIdToken).not.toHaveBeenCalled();
      const enroll = { action: "enroll", householdId, memberId, devicePublicKey: first.publicKey };
      await expect(syncDevicePrivacy.run(enroll, context)).resolves.toMatchObject({
        action: "enroll", wrappedKey: expect.stringMatching(/^[A-Za-z0-9+/]{512}$/),
      });
      expect(verifyIdToken).toHaveBeenCalledWith("session", true);
    } finally {
      vi.doUnmock("../../../src/config");
      vi.doUnmock("firebase-admin/auth");
    }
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

  it("지정한 계정만 기존 조회를 허용하고 가구 수신함·정산과 키 전달은 분리한다", async () => {
    const peer = "account-b";
    const peerVisit = { ...visit, memberId: "member-b" };
    const hash = createHash("sha256").update(JSON.stringify([householdId, peer, peerVisit.memberId])).digest("hex");
    const config = raw.doc("operations/devicePrivacyPilot");
    await config.update({ enabledAt: (await raw.doc(binding).get()).createTime!, inboxReady: true,
      inboxPublicKey: "A".repeat(43), inboxKmsAccountHash: hash });
    const path = root + "/categoryCatalog/current";
    await db.doc(path).set({ householdId, categories: [{ name: "식비" }] });
    const encrypted = (await raw.doc(path).get()).get("privateFieldsV1.categories");
    const fields = { categories: Buffer.from(encrypted, "base64").subarray(0, 16).toString("base64") };
    const unwrap = vi.fn(async () => Buffer.alloc(32, 1));
    const active = privacyFirestore(raw, { unwrap, wrap: async () => { throw new Error("UNEXPECTED_WRAP"); } });
    const query = "privacy.open-fields.v1";
    const router = createHouseholdQueryRouter({
      memberships: new FirebaseHouseholdCommandMembershipAdapter(active),
      handlers: new Map([[query, privateFieldsQuery(active)]]),
    });
    const read = (principalUid: string) => router.execute({ principalUid, request: {
      contractVersion: "household-query.v1", queryId: "read", householdId, query,
      payload: { devicePublicKey: first.publicKey, items: [{ path, fields }] },
    } });
    vi.stubEnv("DEVICE_ONLY_HOUSEHOLD_ID", householdId);
    vi.stubEnv("DEVICE_KMS_ACCOUNT_HASH", hash);
    vi.doMock("../../../src/config", () => ({ db: active, REGION: "asia-northeast3" }));
    try {
      const { syncDevicePrivacy } = await import("../../../src/bootstrap/firebaseDevicePrivacy");
      const context = (uid: string) => ({ auth: { uid } } as Parameters<typeof syncDevicePrivacy.run>[1]);
      await expect(syncDevicePrivacy.run(visit, context(uid)))
        .resolves.toEqual({ action: "visit", deviceInbox: true, settled: false });
      await expect(syncDevicePrivacy.run(peerVisit, context(peer))).resolves.toEqual({ action: "visit", settled: true });
      await expect(syncDevicePrivacy.run(peerVisit, context(uid))).rejects.toMatchObject({ code: "permission-denied" });
      await expect(syncDevicePrivacy.run({ ...visit, kmsAccount: true }, context(uid)))
        .rejects.toMatchObject({ code: "invalid-argument" });
      for (const request of [
        { action: "enroll", devicePublicKey: second.publicKey },
        { action: "inbox" }, { action: "settle" },
        { action: "apply", messageId: "0".repeat(64), body: "{}" },
      ]) {
        await expect(accessDevicePilot(active, peer, { ...peerVisit, ...request }))
          .rejects.toMatchObject({ code: "failed-precondition" });
      }
      await expect(accessDevicePilot(active, uid, { ...visit, action: "inbox" })).resolves.toEqual({ action: "inbox", rows: [] });
      const blocked = { kind: "error", code: "PRIVATE_DATA_UNAVAILABLE" };
      await expect(read(uid)).resolves.toMatchObject(blocked);
      expect(unwrap).not.toHaveBeenCalled();
      await expect(read(peer)).resolves.toMatchObject({ kind: "success", data: { sealedKeys: { ciphertext: expect.any(String) } } });
      // 예외 계정의 요청이 가구 키를 캐시에 남겨도 다른 계정에서 그 키를 재사용할 수 없습니다.
      await expect(read(uid)).resolves.toMatchObject(blocked);
      expect(unwrap).toHaveBeenCalledTimes(1);
      // 가구 키가 캐시에 있어도 새 요청은 매번 예외 계정의 현재 설정을 확인합니다.
      const readCatalog = () => runWithKmsAccount(householdId, peer, peerVisit.memberId,
        async () => (await active.doc(path).get()).get("categories"));
      await expect(readCatalog()).resolves.toEqual([{ name: "식비" }]);
      for (const inboxKmsAccountHash of [FieldValue.delete(), "0".repeat(64)]) {
        await config.update({ inboxKmsAccountHash });
        await expect(syncDevicePrivacy.run(peerVisit, context(peer))).rejects.toMatchObject({ code: "failed-precondition" });
        await expect(readCatalog()).rejects.toThrow("PRIVATE_DEVICE_KEY_REQUIRED");
        await expect(read(peer)).resolves.toMatchObject(blocked);
      }
      await config.update({ inboxKmsAccountHash: hash, inboxReady: false });
      await expect(syncDevicePrivacy.run(peerVisit, context(peer))).rejects.toMatchObject({ code: "failed-precondition" });
      await expect(readCatalog()).rejects.toThrow("PRIVATE_DEVICE_KEY_REQUIRED");
      expect(unwrap).toHaveBeenCalledTimes(1);
    } finally {
      vi.doUnmock("../../../src/config");
      vi.unstubAllEnvs();
    }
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
