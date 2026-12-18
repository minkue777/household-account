import { Timestamp, type DocumentData, type Firestore } from "firebase-admin/firestore";
import { branchEnvelope } from "../../../contexts/payment-capture/android-payment-ingestion/application/captureSubmissionApplication";
import { CaptureMembershipLost } from "../../../contexts/payment-capture/android-payment-ingestion/application/ports/in/captureAuthorizationInputPort";
import type { CaptureSubmissionCommand } from "../../../contexts/payment-capture/android-payment-ingestion/public";
import { memberCapabilities, sha256 } from "../access/firebaseAccessPersistence";
import { isDeviceOnlyHousehold, isKmsAccount, runWithKmsAccount, sealInboxMessage } from "../privacy/deviceOnly";
import { matchesDevicePilot } from "../privacy/devicePilot";
import { commandReceiptId, incomingApprovalFingerprint } from "./captureLedgerIdentity";
import { FirebaseCaptureMembershipResolver, FirebaseCaptureWriteAccess } from "./firebaseCaptureMembershipResolver";
import { Sha256CapturePayloadFingerprint } from "./firebaseCaptureSubmissionReceiptStore";

export function deviceCaptureMessageId({ actor, envelope, rootIdempotencyKey }: CaptureSubmissionCommand): string {
  return sha256(JSON.stringify(["device-capture-v1", actor.householdId, actor.principalId,
    actor.actingMemberId, envelope.originChannel, rootIdempotencyKey]));
}

export function validCaptureId(id?: string): id is string {
  return typeof id === "string" && !!id && id.trim() === id && id !== "." && id !== ".." && !/[/\x00]/.test(id);
}

// 단말이 전달하는 JSON은 원격 입력이다. 서버 전용 수신함에서 발신 세대와 봉인된 내용이 일치해야 한다.
export function deviceCaptureProof(
  householdId: string, messageId: string, generation: string, key: string,
  packet: { ephemeral: string; iv: string; ciphertext: string }, payload: string,
) {
  return sha256(JSON.stringify(["capture-proof-v1", householdId, messageId, generation, key,
    packet.ephemeral, packet.iv, packet.ciphertext, payload]));
}

export function requireCaptureMember(
  householdId: string, principalId: string, actingMemberId: string,
  membership?: DocumentData, person?: DocumentData,
) {
  if (membership?.lifecycleState !== "active" || membership.status !== "active" ||
      membership.principalUid !== principalId || membership.householdId !== householdId ||
      membership.memberId !== actingMemberId || !memberCapabilities(membership).includes("household.write") ||
      membership.deletedAt != null || membership.removedAt != null || person?.lifecycleState !== "active" ||
      person.linkedPrincipalUid !== principalId || person.householdId !== householdId ||
      person.memberId !== actingMemberId || person.status === "removed" || person.deletedAt != null || person.removedAt != null) {
    throw new CaptureMembershipLost();
  }
}

function checkCredential(
  credential: DocumentData | undefined, pointer: DocumentData | undefined,
  credentialId: string, { principalId, householdId, actingMemberId }: CaptureSubmissionCommand["actor"],
) {
  for (const record of [credential, pointer]) {
    if (record?.status !== "active" || record.credentialId !== credentialId ||
        record.subjectUid !== principalId || record.householdId !== householdId ||
        record.memberId !== actingMemberId || record.revokedAt != null || record.replacedByCredentialId != null) {
      throw new CaptureMembershipLost();
    }
  }
  if (!credential || !Number.isSafeInteger(credential.credentialVersion) || credential.credentialVersion < 1 ||
      credential.credentialVersion !== pointer?.credentialVersion || !Array.isArray(credential.capabilities) ||
      credential.capabilities.length !== 1 || credential.capabilities[0] !== "paymentCapture:submit") {
    throw new CaptureMembershipLost();
  }
}

function shortcutReferences(db: Firestore, householdId: string, principalId: string, memberId: string, credentialId?: string) {
  const root = db.collection("households").doc(householdId);
  return credentialId ? [
    root.collection("shortcutCredentials").doc(credentialId),
    root.collection("shortcutCredentialSubjects").doc(sha256([principalId, householdId, memberId].join("\u0000"))),
  ] : [];
}

// 최초 수신 시 서버가 인증한 발신자에게만 적용합니다. 기기가 재생하는 봉투의 actor는 사용하지 않습니다.
export async function runAsCaptureSender<T>(
  db: Firestore, actor: CaptureSubmissionCommand["actor"], submit: () => Promise<T>, credentialId?: string,
): Promise<T> {
  const { householdId, principalId, actingMemberId } = actor;
  if (!householdId || !actingMemberId || !isKmsAccount(householdId, principalId, actingMemberId)) {
    return runWithKmsAccount(householdId, principalId, actingMemberId, submit);
  }
  if (!actor.capabilities.includes("paymentCapture:submit") ||
      (credentialId === undefined ? !actor.membershipGeneration : !validCaptureId(credentialId))) {
    throw new CaptureMembershipLost();
  }
  const resolver = new FirebaseCaptureMembershipResolver(db);
  const root = db.collection("households").doc(householdId);
  await db.runTransaction(async transaction => {
    const [claim, config, house, binding, profile, credential, pointer] = await transaction.getAll(
      resolver.claimReference(principalId), db.doc("operations/devicePrivacyPilot"), root,
      root.collection("memberships").doc(principalId), root.collection("members").doc(actingMemberId),
      ...shortcutReferences(db, householdId, principalId, actingMemberId, credentialId),
    );
    const policy = config.data();
    if (!claim.exists || !matchesDevicePilot(householdId, policy, house.data()) || house.data()?.householdId !== householdId ||
        policy?.inboxReady !== true || policy.inboxKmsAccountHash !== process.env.DEVICE_KMS_ACCOUNT_HASH) {
      throw new CaptureMembershipLost();
    }
    const current = await resolver.resolve(principalId, undefined, { transaction, claim });
    if (current.kind !== "active" || current.householdId !== householdId || current.memberId !== actingMemberId ||
        !current.membershipGeneration || (actor.membershipGeneration && current.membershipGeneration !== actor.membershipGeneration)) {
      throw new CaptureMembershipLost();
    }
    requireCaptureMember(householdId, principalId, actingMemberId, binding.data(), profile.data());
    if (credentialId) checkCredential(credential.data(), pointer.data(), credentialId, actor);
  });
  return runWithKmsAccount(householdId, principalId, actingMemberId, submit);
}

export async function enqueueDeviceCapture(
  db: Firestore, command: CaptureSubmissionCommand, credentialId?: string,
): Promise<"queued" | "balance-only" | "duplicate" | "conflict"> {
  const { actor, envelope, rootIdempotencyKey, verifiedRawPayloadHash } = command;
  const { householdId, principalId, actingMemberId } = actor;
  const ios = envelope.originChannel === "ios-shortcut";
  const source = envelope.sourceEvidence;
  if (!validCaptureId(householdId) || !isDeviceOnlyHousehold(householdId) ||
      !validCaptureId(principalId) || !validCaptureId(actingMemberId) || !actor.capabilities.includes("paymentCapture:submit") ||
      (ios ? !validCaptureId(credentialId) || source.kind !== "ios-shortcut-credential" ||
        source.credentialIdHash !== "sha256:" + sha256(credentialId)
        : credentialId !== undefined || source.kind !== "android-registered-package")) {
    throw new CaptureMembershipLost();
  }
  if (!rootIdempotencyKey.trim() || (!envelope.paymentObservation && !envelope.balanceObservation) ||
      !/^sha256:[a-f0-9]{64}$/.test(envelope.rawPayloadHash) ||
      (verifiedRawPayloadHash !== undefined && verifiedRawPayloadHash !== envelope.rawPayloadHash)) {
    throw new Error("DEVICE_CAPTURE_INVALID");
  }

  const resolver = new FirebaseCaptureMembershipResolver(db);
  let authorized = actor;
  if (ios && !actor.membershipGeneration) {
    const current = await resolver.resolve(principalId);
    if (current.kind !== "active") throw new CaptureMembershipLost();
    authorized = { ...actor, membershipGeneration: current.membershipGeneration };
  }
  const access = new FirebaseCaptureWriteAccess(resolver, authorized);
  const root = db.collection("households").doc(householdId);
  const messageId = deviceCaptureMessageId(command);
  const target = root.collection("deviceCaptureInbox").doc(messageId);
  const approval = incomingApprovalFingerprint(command);
  const dedup = approval && root.collection("deviceCaptureDedup").doc(approval);
  // 구형 Android typed 요청의 해시는 클라이언트가 지정하므로 검증된 입력 전체에 결합합니다.
  const fingerprint = ios || verifiedRawPayloadHash ? envelope.rawPayloadHash :
    new Sha256CapturePayloadFingerprint().fingerprint(branchEnvelope(command, householdId, actingMemberId));
  const credentials = shortcutReferences(db, householdId, principalId, actingMemberId, credentialId);

  return db.runTransaction(async transaction => {
    const [prior, config, house, binding, profile, credential, pointer] = await access.read(
      transaction, target, db.doc("operations/devicePrivacyPilot"), root,
      root.collection("memberships").doc(principalId), root.collection("members").doc(actingMemberId), ...credentials,
    );
    requireCaptureMember(householdId, principalId, actingMemberId, binding.data(), profile.data());
    if (credentialId) checkCredential(credential.data(), pointer.data(), credentialId, actor);
    const settings = config.data();
    const key = settings?.inboxPublicKey;
    if (!matchesDevicePilot(householdId, settings, house.data()) || house.data()?.householdId !== householdId ||
        settings?.inboxReady !== true || typeof key !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(key) ||
        Buffer.from(key, "base64url").toString("base64url") !== key) {
      throw new Error("DEVICE_INBOX_UNAVAILABLE");
    }
    const existing = prior.data();
    if (existing) {
      return existing.householdId === householdId && existing.messageId === messageId &&
        ["stored", "applied", "held"].includes(existing.status) && existing.fingerprint === fingerprint
        ? "duplicate" : "conflict";
    }
    // 전환 전 완료 기록과 기존 승인 키는 보호 필드를 제외하고 조회합니다.
    const [[legacy], claims] = await Promise.all([
      ios ? [] : transaction.getAll(
        root.collection("captureSubmissionReceipts").doc(commandReceiptId(householdId, rootIdempotencyKey)),
        { fieldMask: ["householdId", "rootIdempotencyKey", "state", "membershipGeneration"] },
      ),
      approval && dedup ? transaction.getAll(root.collection("ledgerDedupKeys").doc(approval), dedup,
        { fieldMask: ["state", "transactionId"] }) : [],
    ]);
    const receipt = legacy?.data();
    if (receipt) {
      return receipt.householdId === householdId && receipt.rootIdempotencyKey === rootIdempotencyKey &&
        receipt.state === "completed" && receipt.membershipGeneration === access.membershipGeneration
        ? "duplicate" : "conflict";
    }
    const duplicateApproval = claims.some(claim => claim.exists);
    let message = command;
    if (duplicateApproval) {
      // 다른 채널에서 같은 승인을 받아도 이번 알림에만 있는 잔액은 보존합니다.
      if (!envelope.balanceObservation) return "duplicate";
      const { paymentObservation: _payment, ...balance } = envelope;
      message = { actor, rootIdempotencyKey, envelope: balance };
    }
    const { packet } = sealInboxMessage(key, householdId, messageId, message);
    const membershipGeneration = access.membershipGeneration;
    const proof = deviceCaptureProof(householdId, messageId, membershipGeneration, key, packet, JSON.stringify(message));
    const createdAt = Timestamp.now();
    if (dedup && !duplicateApproval) transaction.create(dedup, { messageId });
    transaction.create(target, { householdId, messageId, status: "stored", createdAt, fingerprint, membershipGeneration, proof, packet });
    transaction.set(root.collection("deviceSignals").doc("captures"), { changedAt: createdAt });
    return duplicateApproval ? "balance-only" : "queued";
  });
}
