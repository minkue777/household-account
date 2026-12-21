import { createDecipheriv, createPrivateKey, createPublicKey, diffieHellman, hkdfSync } from "node:crypto";
import { Timestamp, type Firestore } from "firebase-admin/firestore";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { sha256 } from "../../../src/adapters/firebase/access/firebaseAccessPersistence";
import { commandReceiptId, incomingApprovalFingerprint } from "../../../src/adapters/firebase/payment-capture/captureLedgerIdentity";
import { deviceCaptureMessageId, submitDeviceCapture } from "../../../src/adapters/firebase/payment-capture/deviceCapture";
import { applyDeviceCapture } from "../../../src/adapters/firebase/payment-capture/deviceCaptureReplay";
import { FirebaseCaptureMembershipResolver } from "../../../src/adapters/firebase/payment-capture/firebaseCaptureMembershipResolver";
import { sealInboxMessage } from "../../../src/adapters/firebase/privacy/deviceOnly";
import { privacyFirestore } from "../../../src/adapters/firebase/privacy/householdPrivacy";
import { DeviceWork, runDeviceWork } from "../../../src/adapters/firebase/privacy/deviceWork";
import { accessDevicePilot } from "../../../src/adapters/firebase/privacy/devicePilotStore";
import { decodeProtectedDocument, openMap, sealField } from "../../../src/adapters/firebase/privacy/fieldCipher";
import { CaptureMembershipLost } from "../../../src/contexts/payment-capture/android-payment-ingestion/application/ports/in/captureAuthorizationInputPort";
import type { CaptureSubmissionCommand } from "../../../src/contexts/payment-capture/android-payment-ingestion/public";
import { InMemoryFirestore } from "../../support/in-memory-firestore";
import { categoryCatalogDocument } from "../../support/category-catalog-document";

const householdId = "pilot";
const root = "households/" + householdId;
const legacyInbox = root + "/deviceCaptureInbox/";
const receipts = root + "/captureSubmissionReceipts/";
const dedup = root + "/deviceCaptureDedup/";
const config = "operations/devicePrivacyPilot";
const credentialId = "test-shortcut";
const credential = root + "/shortcutCredentials/" + credentialId;
const pointer = root + "/shortcutCredentialSubjects/" + sha256(["user", householdId, "member"].join("\u0000"));
const deviceKey = Buffer.alloc(32, 7);
const seed = hkdfSync("sha256", deviceKey, Buffer.alloc(32), Buffer.from(JSON.stringify(["device-inbox-private-v1", householdId])), 32);
const receiver = createPrivateKey({
  key: Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), Buffer.from(seed)]),
  format: "der", type: "pkcs8",
});
const inboxPublicKey = createPublicKey(receiver).export({ format: "jwk" }).x!;
const settings = { version: 1, householdId, inboxReady: true, inboxPublicKey };
const capabilities = ["paymentCapture:submit"];
const grant = { subjectUid: "user", householdId, memberId: "member", credentialId, credentialVersion: 1, status: "active" };
const observedAt = "2026-12-12T09:30:00+09:00";
const payment = {
  branchId: "test-approval", observationType: "approval", amountInWon: 1234, zoneId: "Asia/Seoul",
  occurredLocalDate: "2026-12-12", occurredLocalTime: "09:30", merchantEvidence: { rawCandidate: "테스트 가맹점" },
} as const;
const balance = { branchId: "test-balance", currencyType: "gyeonggi", balanceInWon: 9876, observedAt } as const;
const membership = {
  householdId, principalUid: "user", memberId: "member", lifecycleState: "active", status: "active",
  capabilities: ["household.read", "household.write"],
};
const profile = { householdId, linkedPrincipalUid: "user", memberId: "member", lifecycleState: "active" };

// 메모리 저장소에 없는 Firestore 생성 시각만 보충하고 실제 회원 세대 검사를 통과시킵니다.
let snapshotPrototype: { createTime?: Timestamp };
beforeAll(async () => {
  snapshotPrototype = Object.getPrototypeOf(await new InMemoryFirestore().doc("test/snapshot").get());
  snapshotPrototype.createTime = Timestamp.fromMillis(1000);
});
afterAll(() => { delete snapshotPrototype.createTime; });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllEnvs(); vi.doUnmock("../../../src/config"); });

async function fixture() {
  vi.stubEnv("DEVICE_ONLY_HOUSEHOLD_ID", householdId);
  const raw = new InMemoryFirestore();
  const blocked = vi.fn(async (): Promise<never> => { throw new Error("NO_KMS"); });
  const db = privacyFirestore(raw as unknown as Firestore, { wrap: blocked, unwrap: blocked });
  raw.seed(config, settings);
  raw.seed(root, { householdId, devicePilot: true, encryptionVersion: 1, encryptedHouseholdKey: "offline" });
  raw.seed(root + "/memberships/user", membership);
  raw.seed(root + "/members/member", profile);
  raw.seed(credential, { ...grant, capabilities });
  raw.seed(pointer, grant);
  const resolver = new FirebaseCaptureMembershipResolver(db);
  const claim = resolver.claimReference("user").path;
  raw.seed(claim, membership);
  const current = await resolver.resolve("user");
  if (current.kind !== "active" || !current.membershipGeneration) throw new Error("FIXTURE_MEMBERSHIP_REQUIRED");
  const actor = { householdId, principalId: "user", actingMemberId: "member", capabilities };
  const envelope = {
    contractVersion: "capture-envelope.v1", observedAt, parser: { parserId: "test", parserVersion: "1" },
    paymentObservation: payment,
  } as const;
  const androidHash = "sha256:" + sha256("android");
  const android: CaptureSubmissionCommand = {
    actor: { ...actor, membershipGeneration: current.membershipGeneration }, rootIdempotencyKey: "android-request",
    verifiedRawPayloadHash: androidHash,
    envelope: { ...envelope, observationId: "android-request", rawPayloadHash: androidHash,
      originChannel: "android-notification", sourceEvidence: {
        kind: "android-registered-package", sourceType: "test", packageName: "test.app", registryVersion: "1",
      } },
  };
  const ios: CaptureSubmissionCommand = {
    actor, rootIdempotencyKey: "ios-request",
    envelope: { ...envelope, observationId: "ios-request", rawPayloadHash: "sha256:" + sha256("ios"),
      originChannel: "ios-shortcut", sourceEvidence: {
        kind: "ios-shortcut-credential", sourceType: "ios-shortcut", credentialIdHash: "sha256:" + sha256(credentialId),
      } },
  };
  return { raw, db, android, ios, claim, blocked };
}

function open(raw: InMemoryFirestore, command: CaptureSubmissionCommand): CaptureSubmissionCommand {
  const messageId = deviceCaptureMessageId(command);
  const { ephemeral, iv, ciphertext } = raw.document(receipts + messageId)!.packet as Record<string, string>;
  const aad = Buffer.from(JSON.stringify(["device-inbox-v1", householdId, messageId, inboxPublicKey, ephemeral]));
  const shared = diffieHellman({ privateKey: receiver, publicKey: createPublicKey({
    key: { kty: "OKP", crv: "X25519", x: ephemeral }, format: "jwk",
  }) });
  const nonce = Buffer.from(iv, "base64url");
  const key = Buffer.from(hkdfSync("sha256", shared, nonce, aad, 32));
  const bytes = Buffer.from(ciphertext, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAAD(aad);
  decipher.setAuthTag(bytes.subarray(-16));
  return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(0, -16)), decipher.final()]).toString("utf8"));
}

const caller = { householdId, principalUid: "user", actingMemberId: "member" };
const family = { householdId, principalUid: "user2", actingMemberId: "member2" };

function addFamily(raw: InMemoryFirestore) {
  const other = { ...membership, principalUid: family.principalUid, memberId: family.actingMemberId };
  const claim = new FirebaseCaptureMembershipResolver(raw as unknown as Firestore).claimReference(other.principalUid).path;
  raw.seed(claim, other);
  raw.seed(root + "/memberships/user2", other);
  raw.seed(root + "/members/member2", { ...profile, memberId: other.memberId, linkedPrincipalUid: other.principalUid });
  return claim;
}

async function received({ raw, db }: Awaited<ReturnType<typeof fixture>>, command: CaptureSubmissionCommand) {
  const cardEvidence = { companyLabel: "국민", maskedToken: "1234" };
  const source = command.envelope.originChannel;
  const incoming = { ...command, envelope: { ...command.envelope, paymentObservation: {
    ...command.envelope.paymentObservation!, cardEvidence,
  } } };
  expect(await submitDeviceCapture(db, incoming, source === "ios-shortcut" ? credentialId : undefined)).toBe("queued");
  return { messageId: deviceCaptureMessageId(incoming), payload: JSON.stringify(open(raw, incoming)) };
}

describe("결제 예외 재처리", () => {
  it("구버전이 보관한 승인도 중복 수신을 막고 원래 암호문으로 한 번만 처리한다", async () => {
    const { raw, db, android, blocked } = await fixture();
    const messageId = deviceCaptureMessageId(android);
    const membershipGeneration = android.actor.membershipGeneration!;
    const payload = JSON.stringify(android);
    const { packet } = sealInboxMessage(inboxPublicKey, householdId, messageId, android);
    // 구버전의 증명값과 저장 형식을 고정해 새 영수증의 구현이 바뀌어도 호환성을 검사합니다.
    const proof = sha256(JSON.stringify(["capture-proof-v1", householdId, messageId, membershipGeneration,
      inboxPublicKey, packet.ephemeral, packet.iv, packet.ciphertext, payload]));
    raw.seed(legacyInbox + messageId, {
      householdId, messageId, membershipGeneration, fingerprint: android.verifiedRawPayloadHash,
      packet, proof, status: "stored", createdAt: new Date(observedAt),
    });
    raw.seed(dedup + incomingApprovalFingerprint(android), { messageId });
    const read = () => accessDevicePilot(db, caller.principalUid, { action: "inbox", householdId, memberId: caller.actingMemberId });
    await expect(read()).resolves.toMatchObject({ rows: [{ messageId, packet }] });
    expect(await submitDeviceCapture(db, android)).toBe("duplicate");
    const changed = "sha256:" + sha256("other");
    expect(await submitDeviceCapture(db, { ...android, verifiedRawPayloadHash: changed,
      envelope: { ...android.envelope, rawPayloadHash: changed } })).toBe("conflict");
    const submit = vi.fn<Parameters<typeof applyDeviceCapture>[3]>(async command => ({
      kind: "success", value: { completion: "terminal", observationId: command.envelope.observationId },
    }));
    await expect(applyDeviceCapture(db, caller, { messageId, payload }, submit)).resolves.toEqual({ status: "applied" });
    await expect(applyDeviceCapture(db, caller, { messageId, payload }, submit)).resolves.toEqual({ status: "duplicate" });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(raw.document(legacyInbox + messageId)?.status).toBe("applied");
    expect(raw.document(legacyInbox + messageId)?.packet).toBeUndefined();
    expect(raw.document(dedup + incomingApprovalFingerprint(android))).toBeUndefined();
    expect(raw.document(receipts + messageId)).toBeUndefined();
    await expect(read()).resolves.toMatchObject({ rows: [] });
    expect(blocked).not.toHaveBeenCalled();
  });

  it("기기에서 바꾼 금액·송신자·다른 가구·변형된 암호문은 제출하지 않는다", async () => {
    const state = await fixture();
    const { db, raw, android } = state;
    const request = await received(state, android);
    const submit = vi.fn();
    for (const payload of [request.payload.replace("1234", "9999"), request.payload.replace("user", "other")]) {
      await expect(applyDeviceCapture(db, caller, { ...request, payload }, submit)).rejects.toThrow(CaptureMembershipLost);
    }
    await expect(applyDeviceCapture(db, { ...caller, householdId: "other" }, request, submit)).rejects.toThrow(CaptureMembershipLost);
    const path = receipts + request.messageId;
    const row = raw.document(path)!;
    raw.seed(path, { ...row, packet: { ...(row.packet as object), ciphertext: "modified" } });
    await expect(applyDeviceCapture(db, caller, request, submit)).rejects.toThrow(CaptureMembershipLost);
    expect(submit).not.toHaveBeenCalled();
  });

  it("실행자의 권한 상실은 보류 사유가 아니며 같은 ID로 재가입한 발신자의 이전 건만 보류한다", async () => {
    const state = await fixture();
    const { db, raw, ios, claim } = state;
    const familyClaim = addFamily(raw);
    const request = await received(state, ios);
    const submit = vi.fn<Parameters<typeof applyDeviceCapture>[3]>(async (_, access) => {
      raw.remove(familyClaim);
      await db.runTransaction(transaction => access.check(transaction));
      throw new Error("실행 권한이 만료됐습니다.");
    });
    await expect(applyDeviceCapture(db, family, request, submit)).rejects.toThrow(CaptureMembershipLost);
    expect(raw.document(receipts + request.messageId)?.status).toBe("stored");
    expect(raw.document(dedup + incomingApprovalFingerprint(ios))?.messageId).toBe(request.messageId);
    addFamily(raw);
    raw.seed(claim, { ...membership, aggregateVersion: 2 });
    await expect(applyDeviceCapture(db, family, request, submit)).resolves.toEqual({ status: "held" });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(raw.document(receipts + request.messageId)).toMatchObject({ status: "held", retryAt: 0 });
    expect(raw.document(dedup + incomingApprovalFingerprint(ios))).toBeUndefined();
  });

  it("카드 미등록으로 거절된 요청의 재전송은 막고 다른 채널의 같은 승인은 다시 접수한다", async () => {
    const state = await fixture();
    const { db, raw, android, ios } = state;
    const request = await received(state, android);
    await expect(applyDeviceCapture(db, caller, request, async () => ({
      kind: "success", value: { observationId: android.envelope.observationId, completion: "terminal",
        transactionResult: { kind: "rejected", code: "CARD_NOT_REGISTERED_FOR_ACTOR" } },
    }))).resolves.toEqual({ status: "applied" });
    expect(await submitDeviceCapture(db, android)).toBe("duplicate");
    const retry = await received(state, ios);
    expect(raw.document(dedup + incomingApprovalFingerprint(ios))?.messageId).toBe(retry.messageId);
    await expect(applyDeviceCapture(db, caller, request, vi.fn())).resolves.toEqual({ status: "duplicate" });
    expect(await submitDeviceCapture(db, { ...android, rootIdempotencyKey: "another" })).toBe("duplicate");
  });

  it.each(["applied", "held"])("다른 요청이 확보한 승인 예약은 해제하지 않는다 (%s)", async status => {
    const state = await fixture();
    const { db, raw, android, ios, claim } = state;
    addFamily(raw);
    const request = await received(state, android);
    const path = dedup + incomingApprovalFingerprint(android);
    const other = { messageId: deviceCaptureMessageId(ios) };
    raw.seed(path, other);
    if (status === "held") raw.remove(claim);
    await expect(applyDeviceCapture(db, family, request, async () => ({
      kind: "success", value: { observationId: android.envelope.observationId, completion: "terminal" },
    }))).resolves.toEqual({ status });
    expect(raw.document(path)).toEqual(other);
  });

  it("탈퇴한 발신자의 봉투는 보존하고 다음 정상 수신 건은 계속 처리한다", async () => {
    const state = await fixture();
    const { db, raw, android, ios, claim } = state;
    addFamily(raw);
    const request = await received(state, ios);
    const original = raw.document(receipts + request.messageId)!.packet;
    const member = await new FirebaseCaptureMembershipResolver(db).resolve(family.principalUid);
    if (member.kind !== "active") throw new Error("MISSING_MEMBER");
    const next = await received(state, {
      ...android, actor: { ...android.actor, principalId: family.principalUid, actingMemberId: family.actingMemberId,
        membershipGeneration: member.membershipGeneration },
      envelope: { ...android.envelope, paymentObservation: { ...payment, amountInWon: 2345 } },
    });
    raw.remove(claim);
    raw.remove(root + "/memberships/user");
    const submit = vi.fn<Parameters<typeof applyDeviceCapture>[3]>(async command => ({
      kind: "success", value: { completion: "terminal", observationId: command.envelope.observationId },
    }));
    await expect(applyDeviceCapture(db, family, { ...request, payload: request.payload + " " }, submit)).rejects.toThrow(CaptureMembershipLost);
    expect(raw.document(receipts + request.messageId)?.status).toBe("stored");
    await expect(applyDeviceCapture(db, family, request, submit)).resolves.toEqual({ status: "held" });
    expect(raw.document(receipts + request.messageId)).toMatchObject({
      packet: original, status: "held", holdReason: "sender-membership-ended", retryAt: 0,
    });
    const read = () => accessDevicePilot(db, family.principalUid, { action: "inbox", householdId, memberId: family.actingMemberId });
    await expect(read()).resolves.toMatchObject({ rows: [{ messageId: next.messageId }] });
    await expect(applyDeviceCapture(db, family, next, submit)).resolves.toEqual({ status: "applied" });
    expect(submit).toHaveBeenCalledTimes(1);
    await expect(read()).resolves.toMatchObject({ rows: [] });
  });

  it("일부 실패는 다시 시도하고 동시 완료한 두 기기에는 한 번만 완료 결과를 내린다", async () => {
    const state = await fixture();
    const { db, raw, android } = state;
    const request = await received(state, android);
    const observationId = android.envelope.observationId;
    await expect(applyDeviceCapture(db, caller, request, async () => ({
      kind: "success", value: { observationId, completion: "partial-retryable" },
    }))).resolves.toEqual({ status: "retryable" });
    expect(raw.document(receipts + request.messageId)?.status).toBe("stored");
    expect(raw.document(receipts + request.messageId)?.retryAt).toBeGreaterThan(0);
    expect(raw.document(dedup + incomingApprovalFingerprint(android))?.messageId).toBe(request.messageId);
    const result = { kind: "success", value: { observationId, completion: "terminal" } } as const;
    const stalled = applyDeviceCapture(db, caller, request, async () => {
      await expect(applyDeviceCapture(db, caller, request, async () => result))
        .resolves.toEqual({ status: "applied" });
      return result;
    });
    await expect(stalled).resolves.toEqual({ status: "duplicate" });
    await expect(applyDeviceCapture(db, caller, request, vi.fn())).resolves.toEqual({ status: "duplicate" });
    expect(raw.document(receipts + request.messageId)).toMatchObject({ status: "applied", retryAt: 0 });
    expect(raw.document(receipts + request.messageId)?.packet).toBeUndefined();
    expect(raw.document(receipts + request.messageId)?.proof).toBeUndefined();
    await expect(applyDeviceCapture(db, caller, { ...request, payload: request.payload + " " }, vi.fn()))
      .rejects.toThrow(CaptureMembershipLost);
  });

  it("다른 가구원이 처리하거나 오래된 승인이라면 거래 ID를 편집창으로 전달하지 않는다", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    for (const executor of [caller, family]) {
      const state = await fixture();
      addFamily(state.raw);
      vi.setSystemTime(new Date(Date.parse(observedAt) + (executor === caller ? 120_000 : 1)));
      const request = await received(state, state.android);
      const outcome = await applyDeviceCapture(state.db, executor, request, async command => ({
        kind: "success", value: {
          completion: "terminal", observationId: command.envelope.observationId,
          transactionResult: { kind: "created", editable: true, transactionId: "test", aggregateVersion: 1, captureLineageId: "test" },
        },
      }));
      expect(outcome).toEqual({ status: "applied" });
    }
  });

  it("잔액을 남기지 않고 규칙·퀵에딧·취소를 반영하며 iOS 자동 및 수동 알림을 한 번씩 보낸다", async () => {
    const state = await fixture();
    const { raw, db, android, ios, blocked } = state;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(observedAt));
    addFamily(raw);
    raw.seed(root + "/registeredCards/card", { householdId, companyLabel: "국민", lastFour: "1234", ownerMemberId: "member" });
    raw.seed(root + "/categoryCatalog/current", categoryCatalogDocument(householdId, [{ categoryId: "food" }, { categoryId: "etc" }], { defaultCategoryId: "etc" }));
    raw.seed(root + "/merchantRules/rule", { householdId, keyword: "테스트", priority: 1, mapping: { categoryId: "food", memo: "규칙 적용" } });
    // 기기와의 통신 및 FCM만 대체하고 실제 보호 저장소와 승인·취소·발송 경로를 연결한다.
    vi.spyOn(DeviceWork.prototype, "read").mockImplementation(async (path, fields) => openMap(deviceKey, householdId, path, fields));
    vi.spyOn(DeviceWork.prototype, "write").mockImplementation(async (path, values) =>
      Object.fromEntries(Object.entries(values).map(([name, value]) => [name, sealField(deviceKey, householdId, path, name, value)])));
    function stored(path: string) {
      return decodeProtectedDocument(deviceKey, householdId, path, raw.document(path)!);
    }
    const send = vi.fn(async (_message: unknown) => "synthetic");
    const registeredAt = "2026-12-01T00:00:00Z";
    raw.seed("notificationEndpoints/endpoint", { householdId, memberId: "member", status: "active", platform: "ios-pwa",
      registrationId: "synthetic", registrationVersion: 1, bindingVersion: 1, deviceInfo: {}, fid: "test", registeredAt, lastConfirmedAt: registeredAt });
    vi.doMock("../../../src/config", () => ({ db, REGION: "asia-northeast3", messaging: { send } }));
    const { replayDeviceCapture: replay } = await import("../../../src/bootstrap/firebaseCaptureSubmission");
    function replayDeviceCapture(actor: typeof caller, request: Parameters<typeof replay>[1]) {
      return runDeviceWork(db, { householdId, uid: actor.principalUid, memberId: actor.actingMemberId, session: "a".repeat(64) },
        () => replay(actor, request));
    }
    const request = await received(state, { ...android, envelope: { ...android.envelope, balanceObservation: balance } });
    expect(JSON.parse(request.payload).envelope).not.toHaveProperty("balanceObservation");
    // 수신 후 발신자가 예외 계정이 되어도 재생은 동반 기기의 권한과 키만 사용한다.
    vi.stubEnv("DEVICE_KMS_ACCOUNT_HASH", sha256(JSON.stringify([householdId, "user", "member"])));
    expect(() => replay(caller, request)).toThrow("PRIVATE_DEVICE_KEY_REQUIRED");
    // 유효한 다른 회원으로 접속하더라도 원래 회원을 대신해 재생할 수 없습니다.
    raw.seed(root + "/memberships/user2", { ...membership, principalUid: "user2", memberId: "member2" });
    raw.seed(root + "/members/member2", { ...profile, linkedPrincipalUid: "user2", memberId: "member2" });
    await expect(runDeviceWork(db, { householdId, uid: "user2", memberId: "member2", session: "b".repeat(64) },
      () => replay(caller, request))).rejects.toThrow(CaptureMembershipLost);
    const applied = await replayDeviceCapture(caller, request);
    expect(applied).toEqual({ status: "applied", transactionId: expect.any(String) });
    expect(stored(root + "/ledgerTransactions/" + applied.transactionId))
      .toMatchObject({ amountInWon: 1234, categoryId: "food", memo: "규칙 적용" });
    expect(raw.document(dedup + incomingApprovalFingerprint(android))).toBeUndefined();
    expect(await submitDeviceCapture(db, { ...android, rootIdempotencyKey: "different-request" })).toBe("duplicate");
    await expect(replayDeviceCapture(caller, request)).resolves.toEqual({ status: "duplicate" });
    expect(raw.paths(root + "/localCurrencyBalances/")).toEqual([]);
    expect(raw.paths(root + "/balanceObservationReceipts/")).toEqual([]);
    const cancellation = await received(state, { ...android, rootIdempotencyKey: "cancel",
      envelope: { ...android.envelope, observationId: "cancel", balanceObservation: balance, paymentObservation: {
        ...payment, observationType: "cancellation", branchId: "cancel:payment",
      } },
    });
    expect(JSON.parse(cancellation.payload).envelope).not.toHaveProperty("balanceObservation");
    await expect(replayDeviceCapture(caller, cancellation)).resolves.toEqual({ status: "applied" });
    expect(raw.document(root + "/ledgerTransactions/" + applied.transactionId)).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
    const shortcut = await received(state, { ...ios, envelope: { ...ios.envelope, paymentObservation: {
      ...payment, branchId: "ios:payment", amountInWon: 3000,
    } } });
    const { FirebaseDeliveryAssuranceStore } = await import("../../../src/adapters/firebase/notifications/firebaseNotificationDeliveryAdapters");
    vi.spyOn(FirebaseDeliveryAssuranceStore.prototype, "readExpensePreview").mockRejectedValueOnce(new Error("DEVICE_WORK_UNAVAILABLE"));
    await expect(replayDeviceCapture(family, shortcut)).rejects.toThrow("DEVICE_WORK_UNAVAILABLE");
    expect(raw.document(receipts + shortcut.messageId)?.status).toBe("stored");
    expect(send).not.toHaveBeenCalled();
    const [pending] = raw.documentsInCollection("outboxEvents").filter(({ value }) => (value.payload as Record<string, unknown>).deviceDelivery);
    const { consumeNotificationOutbox } = await import("../../../src/bootstrap/firebaseNotificationOutbox");
    await consumeNotificationOutbox.run({ data: await raw.doc(pending.path).get() } as unknown as Parameters<typeof consumeNotificationOutbox.run>[0]);
    expect(send).not.toHaveBeenCalled();
    await expect(replayDeviceCapture(family, shortcut)).resolves.toEqual({ status: "applied" });
    const transactions = raw.documentsInCollection(root + "/ledgerTransactions").map(row => ({
      ...stored(row.path), transactionId: row.path.split("/").at(-1),
    }));
    expect(transactions).toHaveLength(1);
    expect(transactions).toContainEqual(expect.objectContaining({
      creatorMemberId: "member", notificationPolicy: "creator-notification", originChannel: "ios-shortcut",
    }));
    const events = raw.documentsInCollection("outboxEvents").filter(({ value }) => value.eventType === "TransactionRecorded");
    expect(events).toHaveLength(2);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      fid: "test", notification: { title: "테스트 가맹점 3,000원 결제" },
    }));
    await expect(replayDeviceCapture(caller, shortcut)).resolves.toEqual({ status: "duplicate" });
    const { createLedgerHouseholdCommandHandlers } = await import("../../../src/bootstrap/commands/ledgerHouseholdCommandHandlers");
    const command = "ledger.request-notification.v1";
    const handler = createLedgerHouseholdCommandHandlers(db).get(command)!;
    const requester = await new FirebaseCaptureMembershipResolver(db).resolve(family.principalUid);
    if (requester.kind !== "active") throw new Error("MISSING_MEMBER");
    const manual = () => runDeviceWork(db, { householdId, uid: family.principalUid, memberId: family.actingMemberId, session: "c".repeat(64) },
      () => handler.execute({
        actor: { ...family, capabilities: ["household.read", "household.write"], membershipGeneration: requester.membershipGeneration },
        principalUid: family.principalUid, requestedAt: new Date().toISOString(),
        envelope: { contractVersion: "household-command.v1", command, commandId: "notify", idempotencyKey: "notify", householdId,
          payload: { transactionId: transactions[0].transactionId, expectedVersion: 1 } },
      }));
    vi.spyOn(FirebaseDeliveryAssuranceStore.prototype, "readExpensePreview").mockRejectedValueOnce(new Error("DEVICE_WORK_UNAVAILABLE"));
    await expect(manual()).rejects.toThrow("DEVICE_WORK_UNAVAILABLE");
    expect(send).toHaveBeenCalledTimes(1);
    await manual();
    await manual();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({
      fid: "test", notification: { title: "테스트 가맹점 3,000원 결제" },
    }));
    raw.seed(root + "/notificationRecipientPreferences/member", { pushDelivery: "disabled" });
    const muted = await received(state, { ...ios, rootIdempotencyKey: "muted",
      envelope: { ...ios.envelope, observationId: "muted", paymentObservation: { ...payment, branchId: "muted:payment", amountInWon: 3400 } },
    });
    await expect(replayDeviceCapture(caller, muted)).resolves.toEqual({ status: "applied" });
    expect(send).toHaveBeenCalledTimes(2);
    expect(blocked).not.toHaveBeenCalled();
  });
});

describe("기기 전용 결제 수신", () => {
  it.each([
    ["android", false, false], ["ios", false, false], ["android", true, false], ["ios", true, false],
    ["android", true, true], ["ios", true, true],
  ] as const)("%s 승인만 한 번 기록한다 (잔액 포함 %s, 기존 잔액 %s)", async (source, withBalance, hasPrior) => {
    const state = await fixture();
    const { db, raw, blocked } = state;
    raw.seed(config, { ...settings, publicClassificationReady: true });
    const { categories, ...catalog } = categoryCatalogDocument(householdId, [{ categoryId: "etc" }], { defaultCategoryId: "etc" });
    raw.seed(root + "/categoryCatalog/current", { ...catalog, categoryOptionsVersion: catalog.catalogVersion,
      categoryOptions: categories.map(({ budgetInWon: _budget, ...row }) => row) });
    raw.seed(root + "/registeredCards/card", { householdId, companyLabel: "국민", lastFour: "1234", ownerMemberId: "member" });
    const balancePath = root + "/localCurrencyBalances/gyeonggi";
    const previous = { householdId, localCurrencyType: "gyeonggi", balanceId: "previous", balanceVersion: 7,
      observationBoundVersion: 7, updatedAt: Timestamp.fromMillis(Date.parse(observedAt) - 60_000), privateFieldsV1: { balanceInWon: "protected" } };
    if (hasPrior) raw.seed(balancePath, previous);
    const before = raw.document(balancePath);
    const command = { ...state[source], envelope: { ...state[source].envelope, ...(withBalance ? { balanceObservation: balance } : {}),
      paymentObservation: { ...payment, cardEvidence: { companyLabel: "국민", maskedToken: "1234" } },
    } };
    const notify = vi.fn(async () => {});
    const submit = () => submitDeviceCapture(db, command, source === "ios" ? credentialId : undefined, notify);
    await submit();
    expect(await submit()).toBe("duplicate");
    const hash = "sha256:" + sha256("different");
    expect(await submitDeviceCapture(db, {
      ...command, ...(source === "android" ? { verifiedRawPayloadHash: hash } : {}),
      envelope: { ...command.envelope, rawPayloadHash: hash },
    }, source === "ios" ? credentialId : undefined, notify)).toBe("conflict");
    if (source === "android" && !withBalance) {
      expect(await submitDeviceCapture(db, {
        ...command, verifiedRawPayloadHash: hash,
        envelope: { ...command.envelope, rawPayloadHash: hash, balanceObservation: balance,
          paymentObservation: { ...command.envelope.paymentObservation, amountInWon: 4321 } },
      })).toBe("conflict");
      expect(raw.paths(root + "/localCurrencyBalances/")).toHaveLength(0);
    }
    expect(notify).toHaveBeenCalledTimes(source === "ios" ? 1 : 0);
    const transactions = raw.paths(root + "/ledgerTransactions/");
    expect(transactions).toHaveLength(1);
    const path = transactions[0];
    expect(raw.document(path)?.amountInWon).toBeUndefined();
    expect(decodeProtectedDocument(deviceKey, householdId, path, raw.document(path)!)).toMatchObject({
      amountInWon: 1234, creatorMemberId: "member", originChannel: command.envelope.originChannel,
    });
    expect(raw.paths(legacyInbox)).toEqual([]);
    expect(raw.document(balancePath)).toEqual(before);
    expect(raw.paths(root + "/balanceObservationReceipts/")).toEqual([]);
    expect(raw.paths(root + "/homePreferences/")).toEqual([]);
    expect(raw.paths("balances/")).toEqual([]);
    expect(raw.transactionReads().filter(({ path }) => path.includes("/localCurrencyBalances/") || path.includes("/balanceObservationReceipts/"))).toEqual([]);
    if (withBalance) {
      const receipt = raw.document(receipts + deviceCaptureMessageId(command));
      expect(receipt).toMatchObject({ status: "applied", fingerprint: command.envelope.rawPayloadHash });
      expect(receipt?.packet).toBeUndefined();
      expect(receipt?.retryAt).toBeUndefined();
      expect(raw.document("commandReceipts/payment-capture-ledger/receipts/" + commandReceiptId(householdId, payment.branchId)))
        .toMatchObject({ status: "completed", deviceReceipt: { messageId: deviceCaptureMessageId(command) } });
    } else {
      expect(raw.paths(receipts)).toEqual([]);
      expect(raw.paths(dedup)).toEqual([]);
    }
    await expect(accessDevicePilot(db, caller.principalUid, { action: "inbox", householdId, memberId: caller.actingMemberId }))
      .resolves.toMatchObject({ rows: [] });
    expect(blocked).not.toHaveBeenCalled();
  });

  it("분류 준비 전에는 재시도용 영수증과 승인 중복 키만 저장하고 원본 재시도와 충돌을 구분한다", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(observedAt));
    const { db, raw, android, blocked } = await fixture();
    const before = raw.paths();
    const id = deviceCaptureMessageId(android);
    expect(id).toMatch(/^[a-f0-9]{64}$/);
    expect(await submitDeviceCapture(db, android)).toBe("queued");
    const claim = dedup + incomingApprovalFingerprint(android);
    const signal = root + "/deviceSignals/captures";
    expect(raw.paths().filter(path => !before.includes(path)).sort()).toEqual([receipts + id, claim, signal].sort());
    expect(raw.document(claim)).toEqual({ messageId: id });
    const stored = raw.document(receipts + id);
    expect(stored).toEqual({
      householdId, messageId: id, fingerprint: android.verifiedRawPayloadHash, status: "stored", createdAt: expect.anything(), retryAt: Date.now(),
      membershipGeneration: android.actor.membershipGeneration, proof: expect.stringMatching(/^[0-9a-f]{64}$/),
      packet: { ephemeral: expect.any(String), iv: expect.any(String), ciphertext: expect.any(String) },
    });
    expect(raw.document(signal)).toEqual({ changedAt: stored?.createdAt });
    expect(open(raw, android)).toEqual(android);
    expect(await submitDeviceCapture(db, android)).toBe("duplicate");
    const changed = "sha256:" + sha256("other");
    expect(await submitDeviceCapture(db, { ...android, verifiedRawPayloadHash: changed,
      envelope: { ...android.envelope, rawPayloadHash: changed } })).toBe("conflict");
    expect(raw.document(receipts + id)).toEqual(stored);
    expect(blocked).not.toHaveBeenCalled();
  });

  it("구형 APK가 같은 해시를 보내도 본문이 바뀌면 거절한다", async () => {
    const { db, android } = await fixture();
    const typed = { ...android, verifiedRawPayloadHash: undefined };
    expect(await submitDeviceCapture(db, typed)).toBe("queued");
    expect(await submitDeviceCapture(db, { ...typed, envelope: { ...typed.envelope,
      paymentObservation: { ...payment, amountInWon: 9999 } } })).toBe("conflict");
  });

  it.each(["android", "ios"] as const)("%s 복합 알림은 재처리 봉투에 지역화폐 종류만 보존하고 재전송 지문은 유지한다", async source => {
    const state = await fixture();
    const { db, raw } = state;
    const command = state[source];
    const id = source === "ios" ? credentialId : undefined;
    const incoming = { ...command, verifiedRawPayloadHash: undefined, envelope: { ...command.envelope,
      paymentObservation: { ...payment, localCurrencyType: "gyeonggi" as const }, balanceObservation: balance } };
    expect(await submitDeviceCapture(db, incoming, id)).toBe("queued");
    const pending = open(raw, incoming);
    expect(pending.envelope).not.toHaveProperty("balanceObservation");
    expect(pending.envelope.paymentObservation).toEqual(incoming.envelope.paymentObservation);
    expect(await submitDeviceCapture(db, incoming, id)).toBe("duplicate");
    if (source === "android") {
      // 구형 APK는 원문 해시를 지정할 수 있어 미저장 잔액까지 원 요청 지문에 포함합니다.
      expect(await submitDeviceCapture(db, { ...incoming, envelope: { ...incoming.envelope,
        balanceObservation: { ...balance, balanceInWon: 0 } } })).toBe("conflict");
    }
    expect(open(raw, incoming)).toEqual(pending);
    expect(raw.paths(receipts)).toHaveLength(1);
    expect(raw.paths(root + "/balanceObservationReceipts/")).toEqual([]);
    expect(raw.paths(root + "/localCurrencyBalances/")).toEqual([]);
  });

  it.each(["android", "ios"] as const)("%s 잔액 단독은 재수신해도 쓰기 없이 종료하고 발신 권한은 검증한다", async source => {
    const state = await fixture();
    const { db, raw, blocked } = state;
    const command = state[source];
    const id = source === "ios" ? credentialId : undefined;
    raw.seed(config, { ...settings, publicClassificationReady: true });
    const before = raw.paths();
    const { paymentObservation: _payment, ...empty } = command.envelope;
    await expect(submitDeviceCapture(db, { ...command, envelope: empty }, id)).rejects.toThrow("DEVICE_CAPTURE_INVALID");
    await expect(submitDeviceCapture(db, { ...command, verifiedRawPayloadHash: "sha256:" + sha256("wrong") }, id))
      .rejects.toThrow("DEVICE_CAPTURE_INVALID");
    const incoming = { ...command, envelope: { ...empty, balanceObservation: { ...balance, balanceInWon: 0 } } };
    const notify = vi.fn(async () => {});
    const submit = () => submitDeviceCapture(db, incoming, id, notify);
    expect(await submit()).toBe("balance-only");
    expect(await submit()).toBe("balance-only");
    if (source === "ios") raw.seed(credential, { ...grant, capabilities, status: "revoked" });
    else raw.seed(root + "/memberships/user", { ...membership, capabilities: ["household.read"] });
    await expect(submit()).rejects.toThrow(CaptureMembershipLost);
    expect(raw.paths()).toEqual(before);
    expect(notify).not.toHaveBeenCalled();
    expect(blocked).not.toHaveBeenCalled();
  });

  it("iOS에서 받은 승인은 Android 재수신 시 추가하지 않으며 별도 취소는 보존한다", async () => {
    const { db, raw, ios, android, blocked } = await fixture();
    expect(await submitDeviceCapture(db, ios, credentialId)).toBe("queued");
    expect(open(raw, ios)).toEqual(ios);
    expect(await submitDeviceCapture(db, ios, credentialId)).toBe("duplicate");
    expect(await submitDeviceCapture(db, android)).toBe("duplicate");
    expect(raw.paths(receipts)).toHaveLength(1);
    const cancel: CaptureSubmissionCommand = { ...android, rootIdempotencyKey: "cancel", envelope: {
      ...android.envelope, observationId: "cancel", paymentObservation: { ...payment, observationType: "cancellation" },
    } };
    expect(await submitDeviceCapture(db, cancel)).toBe("queued");
    expect(open(raw, cancel)).toEqual(cancel);
    expect(raw.paths(dedup)).toHaveLength(1);
    expect(blocked).not.toHaveBeenCalled();
  });

  it("다른 채널의 중복 승인과 함께 온 잔액은 이전 잔액을 바꾸거나 재처리 봉투를 만들지 않는다", async () => {
    const { db, raw, ios, android } = await fixture();
    await submitDeviceCapture(db, android);
    raw.seed(config, { ...settings, publicClassificationReady: true });
    const previous = { householdId, balanceId: "earlier", localCurrencyType: "gyeonggi", balanceVersion: 2 };
    raw.seed(root + "/localCurrencyBalances/gyeonggi", previous);
    const other = { ...ios, approvalAmountInWon: 2300, parsedMemo: "테스트 메모",
      envelope: { ...ios.envelope, balanceObservation: balance } };
    const before = raw.paths();
    expect(await submitDeviceCapture(db, other, credentialId)).toBe("duplicate");
    expect(await submitDeviceCapture(db, other, credentialId)).toBe("duplicate");
    expect(raw.document(receipts + deviceCaptureMessageId(other))).toBeUndefined();
    expect(raw.document(root + "/localCurrencyBalances/gyeonggi")).toEqual(previous);
    expect(raw.paths()).toEqual(before);
    expect(raw.paths(receipts)).toHaveLength(1);
    expect(raw.paths(dedup)).toHaveLength(1);
  });

  it.each(["active", "cancelled"])("기존 원장의 %s 승인 키는 KMS 없이 중복 처리한다", async state => {
    const { db, raw, android, blocked } = await fixture();
    raw.seed(root + "/ledgerDedupKeys/" + incomingApprovalFingerprint(android), {
      householdId, state, privateFieldsV1: { claimedAt: "offline" },
    });
    expect(await submitDeviceCapture(db, android)).toBe("duplicate");
    expect(raw.paths(receipts)).toHaveLength(0);
    expect(raw.paths(dedup)).toHaveLength(0);
    expect(blocked).not.toHaveBeenCalled();
  });

  it("이전 APK가 완료했던 요청을 보호된 영수증의 본문 없이 구별한다", async () => {
    const { db, raw, android, blocked } = await fixture();
    const key = android.rootIdempotencyKey;
    const path = receipts + commandReceiptId(householdId, key);
    raw.seed(path, {
      householdId, rootIdempotencyKey: key, membershipGeneration: android.actor.membershipGeneration,
      state: "completed", privateFieldsV1: { payloadFingerprint: "offline" },
    });
    expect(await submitDeviceCapture(db, android)).toBe("duplicate");
    expect(raw.paths(receipts)).toEqual([path]);
    expect(raw.paths(legacyInbox)).toEqual([]);
    expect(blocked).not.toHaveBeenCalled();
  });

  it.each([
    { inboxReady: false }, { householdId: "another" }, { inboxPublicKey: "invalid" },
    { inboxPublicKey: Buffer.alloc(32).toString("base64url") },
  ])("등록을 검증할 수 없으면 암호문과 중복 키를 모두 남기지 않는다 (#%#)", async override => {
    const { db, raw, android } = await fixture();
    raw.seed(config, { ...settings, ...override });
    await expect(submitDeviceCapture(db, android)).rejects.toThrow();
    expect(raw.paths(receipts)).toHaveLength(0);
    expect(raw.paths(dedup)).toHaveLength(0);
  });

  it("활성 대상에서 빠진 가구와 재가입 전 요청을 거절한다", async () => {
    const { db, raw, android, claim } = await fixture();
    vi.stubEnv("DEVICE_ONLY_HOUSEHOLD_ID", "other");
    await expect(submitDeviceCapture(db, android)).rejects.toThrow(CaptureMembershipLost);
    vi.stubEnv("DEVICE_ONLY_HOUSEHOLD_ID", householdId);
    raw.seed(claim, { ...membership, aggregateVersion: 2 });
    await expect(submitDeviceCapture(db, android)).rejects.toThrow(CaptureMembershipLost);
    expect(raw.paths(receipts)).toHaveLength(0);
  });

  it.each([
    [root + "/memberships/user", { ...membership, capabilities: ["household.read"] }],
    [root + "/members/member", { ...profile, linkedPrincipalUid: "other" }],
    [credential, { ...grant, capabilities, status: "revoked" }],
    [credential, { ...grant, capabilities, subjectUid: "other" }],
    [pointer, { ...grant, credentialVersion: 2, credentialId: "replaced" }],
  ] as const)("이미 보낸 요청도 접근 권한과 단축어 소유 상태를 다시 검증한다 (#%#)", async (path, value) => {
    const { db, raw, ios } = await fixture();
    await expect(submitDeviceCapture(db, ios)).rejects.toThrow(CaptureMembershipLost);
    await expect(submitDeviceCapture(db, ios, "wrong")).rejects.toThrow(CaptureMembershipLost);
    await submitDeviceCapture(db, ios, credentialId);
    raw.seed(path, value);
    await expect(submitDeviceCapture(db, ios, credentialId)).rejects.toThrow(CaptureMembershipLost);
    expect(raw.paths(receipts)).toHaveLength(1);
  });
});
