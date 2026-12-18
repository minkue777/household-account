import { createDecipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync } from "node:crypto";
import { Timestamp, type Firestore } from "firebase-admin/firestore";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { sha256 } from "../../../src/adapters/firebase/access/firebaseAccessPersistence";
import { commandReceiptId, incomingApprovalFingerprint } from "../../../src/adapters/firebase/payment-capture/captureLedgerIdentity";
import { deviceCaptureMessageId, enqueueDeviceCapture } from "../../../src/adapters/firebase/payment-capture/deviceCaptureInbox";
import { FirebaseCaptureMembershipResolver } from "../../../src/adapters/firebase/payment-capture/firebaseCaptureMembershipResolver";
import { privacyFirestore } from "../../../src/adapters/firebase/privacy/householdPrivacy";
import { CaptureMembershipLost } from "../../../src/contexts/payment-capture/android-payment-ingestion/application/ports/in/captureAuthorizationInputPort";
import type { CaptureSubmissionCommand } from "../../../src/contexts/payment-capture/android-payment-ingestion/public";
import { InMemoryFirestore } from "../../support/in-memory-firestore";

const householdId = "pilot";
const root = "households/" + householdId;
const inbox = root + "/deviceCaptureInbox/";
const dedup = root + "/deviceCaptureDedup/";
const config = "operations/devicePrivacyPilot";
const credentialId = "test-shortcut";
const credential = root + "/shortcutCredentials/" + credentialId;
const pointer = root + "/shortcutCredentialSubjects/" + sha256(["user", householdId, "member"].join("\u0000"));
const receiver = generateKeyPairSync("x25519");
const inboxPublicKey = receiver.publicKey.export({ format: "jwk" }).x!;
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
afterEach(() => { vi.unstubAllEnvs(); });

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
  const { ephemeral, iv, ciphertext } = raw.document(inbox + messageId)!.packet as Record<string, string>;
  const aad = Buffer.from(JSON.stringify(["device-inbox-v1", householdId, messageId, inboxPublicKey, ephemeral]));
  const shared = diffieHellman({ privateKey: receiver.privateKey, publicKey: createPublicKey({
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

describe("기기 전용 결제 수신", () => {
  it("원장 변경 없이 암호문과 승인 중복 키만 저장하고 원본 재시도와 충돌을 구분한다", async () => {
    const { db, raw, android, blocked } = await fixture();
    const before = raw.paths();
    const id = deviceCaptureMessageId(android);
    expect(id).toMatch(/^[a-f0-9]{64}$/);
    expect(await enqueueDeviceCapture(db, android)).toBe("queued");
    const claim = dedup + incomingApprovalFingerprint(android);
    expect(raw.paths().filter(path => !before.includes(path)).sort()).toEqual([inbox + id, claim].sort());
    expect(raw.document(claim)).toEqual({ messageId: id });
    const stored = raw.document(inbox + id);
    expect(stored).toEqual({
      householdId, messageId: id, fingerprint: android.verifiedRawPayloadHash, status: "stored", createdAt: expect.anything(),
      packet: { ephemeral: expect.any(String), iv: expect.any(String), ciphertext: expect.any(String) },
    });
    expect(open(raw, android)).toEqual(android);
    expect(await enqueueDeviceCapture(db, android)).toBe("duplicate");
    const changed = "sha256:" + sha256("other");
    expect(await enqueueDeviceCapture(db, { ...android, verifiedRawPayloadHash: changed,
      envelope: { ...android.envelope, rawPayloadHash: changed } })).toBe("conflict");
    expect(raw.document(inbox + id)).toEqual(stored);
    expect(blocked).not.toHaveBeenCalled();
  });

  it("구형 APK가 같은 해시를 보내도 본문이 바뀌면 거절한다", async () => {
    const { db, android } = await fixture();
    const typed = { ...android, verifiedRawPayloadHash: undefined };
    expect(await enqueueDeviceCapture(db, typed)).toBe("queued");
    expect(await enqueueDeviceCapture(db, { ...typed, envelope: { ...typed.envelope,
      paymentObservation: { ...payment, amountInWon: 9999 } } })).toBe("conflict");
  });

  it("잔액 단독 수신은 승인 키를 만들지 않고, 빈 알림과 검증 해시 불일치는 저장하지 않는다", async () => {
    const { db, raw, android } = await fixture();
    const { paymentObservation: _payment, ...empty } = android.envelope;
    await expect(enqueueDeviceCapture(db, { ...android, envelope: empty })).rejects.toThrow("DEVICE_CAPTURE_INVALID");
    await expect(enqueueDeviceCapture(db, { ...android, verifiedRawPayloadHash: "sha256:" + sha256("wrong") }))
      .rejects.toThrow("DEVICE_CAPTURE_INVALID");
    const incoming = { ...android, envelope: { ...empty, balanceObservation: balance } };
    expect(await enqueueDeviceCapture(db, incoming)).toBe("queued");
    expect(open(raw, incoming)).toEqual(incoming);
    expect(raw.paths(dedup)).toHaveLength(0);
  });

  it("iOS에서 받은 승인은 Android 재수신 시 추가하지 않으며 별도 취소는 보존한다", async () => {
    const { db, raw, ios, android, blocked } = await fixture();
    expect(await enqueueDeviceCapture(db, ios, credentialId)).toBe("queued");
    expect(open(raw, ios)).toEqual(ios);
    expect(await enqueueDeviceCapture(db, ios, credentialId)).toBe("duplicate");
    expect(await enqueueDeviceCapture(db, android)).toBe("duplicate");
    expect(raw.paths(inbox)).toHaveLength(1);
    const cancel: CaptureSubmissionCommand = { ...android, rootIdempotencyKey: "cancel", envelope: {
      ...android.envelope, observationId: "cancel", paymentObservation: { ...payment, observationType: "cancellation" },
    } };
    expect(await enqueueDeviceCapture(db, cancel)).toBe("queued");
    expect(open(raw, cancel)).toEqual(cancel);
    expect(raw.paths(dedup)).toHaveLength(1);
    expect(blocked).not.toHaveBeenCalled();
  });

  it("다른 채널의 중복 승인과 함께 도착한 잔액은 결제 정보 없이 한 번 보존한다", async () => {
    const { db, raw, ios, android } = await fixture();
    await enqueueDeviceCapture(db, android);
    const other = { ...ios, approvalAmountInWon: 2300, parsedMemo: "테스트 메모",
      envelope: { ...ios.envelope, balanceObservation: balance } };
    expect(await enqueueDeviceCapture(db, other, credentialId)).toBe("queued");
    const { paymentObservation: _payment, ...rest } = other.envelope;
    expect(open(raw, other)).toEqual({ actor: ios.actor, rootIdempotencyKey: ios.rootIdempotencyKey, envelope: rest });
    expect(await enqueueDeviceCapture(db, other, credentialId)).toBe("duplicate");
    expect(raw.paths(inbox)).toHaveLength(2);
    expect(raw.paths(dedup)).toHaveLength(1);
  });

  it.each(["active", "cancelled"])("기존 원장의 %s 승인 키는 KMS 없이 중복 처리한다", async state => {
    const { db, raw, android, blocked } = await fixture();
    raw.seed(root + "/ledgerDedupKeys/" + incomingApprovalFingerprint(android), {
      householdId, state, privateFieldsV1: { claimedAt: "offline" },
    });
    expect(await enqueueDeviceCapture(db, android)).toBe("duplicate");
    expect(raw.paths(inbox)).toHaveLength(0);
    expect(raw.paths(dedup)).toHaveLength(0);
    expect(blocked).not.toHaveBeenCalled();
  });

  it("이전 APK가 완료했던 요청을 보호된 영수증의 본문 없이 구별한다", async () => {
    const { db, raw, android, blocked } = await fixture();
    const key = android.rootIdempotencyKey;
    raw.seed(root + "/captureSubmissionReceipts/" + commandReceiptId(householdId, key), {
      householdId, rootIdempotencyKey: key, membershipGeneration: android.actor.membershipGeneration,
      state: "completed", privateFieldsV1: { payloadFingerprint: "offline" },
    });
    expect(await enqueueDeviceCapture(db, android)).toBe("duplicate");
    expect(raw.paths(inbox)).toHaveLength(0);
    expect(blocked).not.toHaveBeenCalled();
  });

  it.each([
    { inboxReady: false }, { householdId: "another" }, { inboxPublicKey: "invalid" },
    { inboxPublicKey: Buffer.alloc(32).toString("base64url") },
  ])("등록을 검증할 수 없으면 암호문과 중복 키를 모두 남기지 않는다 (#%#)", async override => {
    const { db, raw, android } = await fixture();
    raw.seed(config, { ...settings, ...override });
    await expect(enqueueDeviceCapture(db, android)).rejects.toThrow();
    expect(raw.paths(inbox)).toHaveLength(0);
    expect(raw.paths(dedup)).toHaveLength(0);
  });

  it("활성 대상에서 빠진 가구와 재가입 전 요청을 거절한다", async () => {
    const { db, raw, android, claim } = await fixture();
    vi.stubEnv("DEVICE_ONLY_HOUSEHOLD_ID", "other");
    await expect(enqueueDeviceCapture(db, android)).rejects.toThrow(CaptureMembershipLost);
    vi.stubEnv("DEVICE_ONLY_HOUSEHOLD_ID", householdId);
    raw.seed(claim, { ...membership, aggregateVersion: 2 });
    await expect(enqueueDeviceCapture(db, android)).rejects.toThrow(CaptureMembershipLost);
    expect(raw.paths(inbox)).toHaveLength(0);
  });

  it.each([
    [root + "/memberships/user", { ...membership, capabilities: ["household.read"] }],
    [root + "/members/member", { ...profile, linkedPrincipalUid: "other" }],
    [credential, { ...grant, capabilities, status: "revoked" }],
    [credential, { ...grant, capabilities, subjectUid: "other" }],
    [pointer, { ...grant, credentialVersion: 2, credentialId: "replaced" }],
  ] as const)("이미 보낸 요청도 접근 권한과 단축어 소유 상태를 다시 검증한다 (#%#)", async (path, value) => {
    const { db, raw, ios } = await fixture();
    await expect(enqueueDeviceCapture(db, ios)).rejects.toThrow(CaptureMembershipLost);
    await expect(enqueueDeviceCapture(db, ios, "wrong")).rejects.toThrow(CaptureMembershipLost);
    await enqueueDeviceCapture(db, ios, credentialId);
    raw.seed(path, value);
    await expect(enqueueDeviceCapture(db, ios, credentialId)).rejects.toThrow(CaptureMembershipLost);
    expect(raw.paths(inbox)).toHaveLength(1);
  });
});
