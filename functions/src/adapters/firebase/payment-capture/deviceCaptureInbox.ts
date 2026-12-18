import { Timestamp, type DocumentData, type Firestore } from "firebase-admin/firestore";
import { branchEnvelope } from "../../../contexts/payment-capture/android-payment-ingestion/application/captureSubmissionApplication";
import { CaptureMembershipLost } from "../../../contexts/payment-capture/android-payment-ingestion/application/ports/in/captureAuthorizationInputPort";
import type { CaptureSubmissionCommand } from "../../../contexts/payment-capture/android-payment-ingestion/public";
import { memberCapabilities, sha256 } from "../access/firebaseAccessPersistence";
import { isDeviceOnlyHousehold, isKmsAccount, runWithKmsAccount, sealInboxMessage } from "../privacy/deviceOnly";
import { matchesDevicePilot } from "../privacy/devicePilot";
import { commandReceiptId, incomingApprovalFingerprint } from "./captureLedgerIdentity";
import { recordDeviceApproval, type ImmediateApproval } from "./deviceCaptureApproval";
import { queueQuickEdit, quickEditRef } from "./deviceQuickEdits";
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

type SavedCapture = { message: CaptureSubmissionCommand; recorded?: ImmediateApproval; status: "queued" | "balance-only" | "recorded" };
type InboxResult = SavedCapture["status"] | "duplicate" | "conflict";

export async function enqueueDeviceCapture(
  db: Firestore, command: CaptureSubmissionCommand, credentialId?: string,
  notify?: (householdId: string, approval: ImmediateApproval) => Promise<void>,
): Promise<InboxResult> {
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
  const edits = !ios && verifiedRawPayloadHash && approval
    ? quickEditRef(root, principalId, actingMemberId, access.membershipGeneration) : undefined;
  // 구형 Android typed 요청의 해시는 클라이언트가 지정하므로 검증된 입력 전체에 결합합니다.
  const fingerprint = ios || verifiedRawPayloadHash ? envelope.rawPayloadHash :
    new Sha256CapturePayloadFingerprint().fingerprint(branchEnvelope(command, householdId, actingMemberId));
  const credentials = shortcutReferences(db, householdId, principalId, actingMemberId, credentialId);

  let attemptedApproval = false;
  const commit = (immediate: boolean) => db.runTransaction<"duplicate" | "conflict" | SavedCapture>(async transaction => {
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
    const [[legacy], claims, pending] = await Promise.all([
      ios ? [] : transaction.getAll(
        root.collection("captureSubmissionReceipts").doc(commandReceiptId(householdId, rootIdempotencyKey)),
        { fieldMask: ["householdId", "rootIdempotencyKey", "state", "membershipGeneration"] },
      ),
      approval && dedup ? transaction.getAll(root.collection("ledgerDedupKeys").doc(approval), dedup,
        { fieldMask: ["state", "transactionId"] }) : [],
      immediate && edits && settings.publicClassificationReady === true ? transaction.get(edits) : undefined,
    ]);
    const previous = legacy?.data();
    if (previous) {
      return previous.householdId === householdId && previous.rootIdempotencyKey === rootIdempotencyKey &&
        previous.state === "completed" && previous.membershipGeneration === access.membershipGeneration
        ? "duplicate" : "conflict";
    }
    const duplicateApproval = claims.some(claim => claim.exists);
    let message = command;
    let recorded: ImmediateApproval | undefined;
    if (duplicateApproval) {
      // 다른 채널에서 같은 승인을 받아도 이번 알림에만 있는 잔액은 보존합니다.
      if (!envelope.balanceObservation) return "duplicate";
      const { paymentObservation: _payment, ...balance } = envelope;
      message = { actor, rootIdempotencyKey, envelope: balance };
    } else if (immediate && approval && settings.publicClassificationReady === true) {
      attemptedApproval = true;
      const result = await recordDeviceApproval(db, transaction, command, claims[0], access.membershipGeneration, key);
      if (result === "conflict") return result;
      recorded = result;
    }
    const membershipGeneration = access.membershipGeneration;
    const createdAt = Timestamp.now();
    const receipt = { householdId, messageId, createdAt, fingerprint, membershipGeneration };
    if (dedup && !duplicateApproval) transaction.create(dedup, { messageId });
    const edit = recorded && pending && approval
      ? queueQuickEdit(transaction, pending, approval, envelope.observedAt) : undefined;
    if (edit && !recorded?.forwardToFamily && !envelope.balanceObservation) {
      // 일반 승인은 거래와 편집 대상을 한 번에 확정한다. 재전송 판정에는 영수증만 필요하다.
      transaction.create(target, { ...receipt, status: "applied", appliedAt: createdAt });
    } else {
      const { packet } = sealInboxMessage(key, householdId, messageId, message);
      const proof = deviceCaptureProof(householdId, messageId, membershipGeneration, key, packet, JSON.stringify(message));
      transaction.create(target, { ...receipt, status: "stored", proof, packet,
        ...(recorded ? { approvalRecorded: true } : {}), ...(edit ? { directQuickEdit: true } : {}) });
    }
    transaction.set(root.collection("deviceSignals").doc("captures"), { changedAt: createdAt });
    return { message, recorded, status: duplicateApproval ? "balance-only" : edit ?? "queued" };
  });
  const saved = await commit(true).catch(error => {
    // 공개키 저장을 포함한 트랜잭션 전체가 실패하면 권한·중복부터 다시 확인해 봉투만 남긴다.
    if (!attemptedApproval || error instanceof CaptureMembershipLost) throw error;
    return commit(false);
  });
  if (typeof saved === "string") return saved;
  // 중복 승인에서 잔액만 남겼을 때도 실제로 봉인한 명령으로 처리한다.
  const awaitingNotification = ios || saved.recorded?.forwardToFamily === true;
  const balance = saved.message.envelope.balanceObservation
    ? import("./deviceCaptureBalance").then(module => module.tryRecordDeviceBalance(db, saved.message, messageId, awaitingNotification))
      .catch(() => { /* 저장된 봉투에서 기기가 재시도한다. */ })
    : undefined;
  if (saved.recorded && notify && awaitingNotification) {
    try {
      await notify(householdId, saved.recorded);
      // 구형 typed 요청은 기존 기기 처리에서 편집 대상을 결정한다.
      if (ios ? !balance : verifiedRawPayloadHash && (!balance || await balance)) {
        await db.runTransaction(async tx => {
          const row = (await tx.get(target)).data();
          if (row?.status === "stored" && row.fingerprint === fingerprint &&
              row.membershipGeneration === access.membershipGeneration) {
            tx.update(target, { status: "applied", appliedAt: Timestamp.now() });
          }
        });
      }
    } catch {
      // 알림 및 마감 실패 시 봉투는 stored다. 다음 접속에서 같은 원장 영수증과 발송 기록을 사용한다.
    }
  }
  await balance;
  return saved.status;
}
