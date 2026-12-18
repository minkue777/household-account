import { randomUUID } from "node:crypto";
import { Timestamp, type DocumentData, type Firestore } from "firebase-admin/firestore";
import { branchEnvelope } from "../../../contexts/payment-capture/android-payment-ingestion/application/captureSubmissionApplication";
import { CaptureMembershipLost } from "../../../contexts/payment-capture/android-payment-ingestion/application/ports/in/captureAuthorizationInputPort";
import type { CaptureSubmissionCommand } from "../../../contexts/payment-capture/android-payment-ingestion/public";
import { memberCapabilities, sha256 } from "../access/firebaseAccessPersistence";
import { isDeviceOnlyHousehold, isKmsAccount, runWithKmsAccount, sealInboxMessage } from "../privacy/deviceOnly";
import { enableCaptureWrites } from "../privacy/deviceCaptureFields";
import { firestoreTtlAfter } from "../shared/firestoreTtl";
import { ledgerReceiptRef } from "./firebaseCaptureLedgerPersistence";
import { prepareDeviceBalance } from "./deviceCaptureBalance";
import { matchesDevicePilot } from "../privacy/devicePilot";
import { commandReceiptId, incomingApprovalFingerprint } from "./captureLedgerIdentity";
import { recordDeviceApproval, type ImmediateApproval } from "./deviceCaptureApproval";
import { queueQuickEdit, quickEditAvailable, quickEditRef, replayNativeQuickEdit, type NativeQuickEditResult } from "./deviceQuickEdits";
import { FirebaseCaptureMembershipResolver, FirebaseCaptureWriteAccess } from "./firebaseCaptureMembershipResolver";
import { Sha256CapturePayloadFingerprint } from "./firebaseCaptureSubmissionReceiptStore";

export function deviceCaptureMessageId({ actor, envelope, rootIdempotencyKey }: CaptureSubmissionCommand): string {
  return sha256(JSON.stringify(["device-capture-v1", actor.householdId, actor.principalId,
    actor.actingMemberId, envelope.originChannel, rootIdempotencyKey]));
}

export function validCaptureId(id?: string): id is string {
  return typeof id === "string" && !!id && id.trim() === id && id !== "." && id !== ".." && !/[/\x00]/.test(id);
}

// 단말이 전달하는 JSON은 원격 입력이다. 미처리 영수증에서 발신 세대와 봉인된 내용이 일치해야 한다.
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

type SavedCapture = { recorded?: ImmediateApproval; result: "queued" | "balance-only" | "recorded" | NativeQuickEditResult };
type DeviceCaptureResult = SavedCapture["result"] | "duplicate" | "conflict";

export async function submitDeviceCapture(
  db: Firestore, command: CaptureSubmissionCommand, credentialId?: string,
  notify?: (householdId: string, approval: ImmediateApproval) => Promise<void>,
  nativeQuickEdit?: string,
): Promise<DeviceCaptureResult> {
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
  const target = root.collection("captureSubmissionReceipts").doc(messageId);
  const legacyInbox = root.collection("deviceCaptureInbox").doc(messageId);
  // Android는 같은 요청이 단독 승인에서 복합 승인으로 바뀌어도 최초 영수증을 확인합니다.
  const branchId = envelope.paymentObservation?.branchId;
  const ledgerKey = ios && branchId ? branchId : rootIdempotencyKey;
  const extraBranch = !ios && envelope.balanceObservation && branchId && branchId !== ledgerKey
    ? [ledgerReceiptRef(db, householdId, branchId)] : [];
  const approval = incomingApprovalFingerprint(command);
  const dedup = approval && root.collection("deviceCaptureDedup").doc(approval);
  const token = !ios && approval && verifiedRawPayloadHash && command.paymentKind !== "bill" ? nativeQuickEdit : undefined;
  const edits = !ios && approval && !token
    ? quickEditRef(root, principalId, actingMemberId, access.membershipGeneration) : undefined;
  // 구형 Android typed 요청의 해시는 클라이언트가 지정하므로 검증된 입력 전체에 결합합니다.
  const fingerprint = ios || verifiedRawPayloadHash ? envelope.rawPayloadHash :
    new Sha256CapturePayloadFingerprint().fingerprint(branchEnvelope(command, householdId, actingMemberId));
  const credentials = shortcutReferences(db, householdId, principalId, actingMemberId, credentialId);

  let attemptedWrite = false;
  const commit = (immediate: boolean) => db.runTransaction<"duplicate" | "conflict" | SavedCapture>(async transaction => {
    const [prior, old, config, house, binding, profile, credential, pointer] = await access.read(
      transaction, target, legacyInbox, db.doc("operations/devicePrivacyPilot"), root,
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
    const membershipGeneration = access.membershipGeneration;
    const nativeToken = token && settings.publicClassificationReady === true && quickEditAvailable(envelope.observedAt)
      ? token : undefined;
    const existing = prior.data() ?? old.data();
    if (existing) {
      if (existing.membershipGeneration !== membershipGeneration) throw new CaptureMembershipLost();
      if (existing.householdId !== householdId || existing.messageId !== messageId ||
          !["stored", "applied", "held"].includes(existing.status) || existing.fingerprint !== fingerprint) return "conflict";
      // 잔액과 함께 받은 승인은 원 요청과 실제 승인 분기의 영수증이 모두 일치해야 합니다.
      if (!nativeToken || !prior.exists || existing.status === "held" || !envelope.balanceObservation) return "duplicate";
    }
    // 직접 저장한 승인은 기존 원장 영수증으로 재전송과 본문 충돌을 구별합니다.
    const [[ledger, branch], [legacy], claims, pending] = await Promise.all([
      transaction.getAll(ledgerReceiptRef(db, householdId, ledgerKey), ...extraBranch,
        { fieldMask: ["deviceReceipt", "membershipGeneration", "householdId", "status"] }),
      ios ? [] : transaction.getAll(
        root.collection("captureSubmissionReceipts").doc(commandReceiptId(householdId, rootIdempotencyKey)),
        { fieldMask: ["householdId", "rootIdempotencyKey", "state", "membershipGeneration"] },
      ),
      approval && dedup ? transaction.getAll(root.collection("ledgerDedupKeys").doc(approval), dedup,
        { fieldMask: ["state", "transactionId"] }) : [],
      immediate && edits && settings.publicClassificationReady === true ? transaction.get(edits) : undefined,
    ]);
    const direct = (existing ? branch ?? ledger : ledger).data();
    if (direct?.deviceReceipt) {
      if (direct.householdId !== householdId || direct.membershipGeneration !== membershipGeneration ||
          direct.status !== "completed" || direct.deviceReceipt.messageId !== messageId ||
          direct.deviceReceipt.fingerprint !== fingerprint) return "conflict";
      if (nativeToken && approval) {
        const result = await replayNativeQuickEdit(transaction, root, approval, key, {
          token: nativeToken, uid: principalId, memberId: actingMemberId, membershipGeneration,
        });
        if (result) return { result };
      }
      return "duplicate";
    }
    if (existing) return "duplicate";
    const previous = legacy?.data();
    if (previous) {
      return previous.householdId === householdId && previous.rootIdempotencyKey === rootIdempotencyKey &&
        previous.state === "completed" && previous.membershipGeneration === access.membershipGeneration
        ? "duplicate" : "conflict";
    }
    const duplicateApproval = claims.some(claim => claim.exists);
    if (duplicateApproval && !envelope.balanceObservation) return "duplicate";

    // 잔액과 승인에 필요한 조회는 쓰기 전에 마치고, 함께 커밋합니다.
    const balance = immediate && envelope.balanceObservation
      ? await prepareDeviceBalance(db, transaction, command).catch(error => {
        if (error instanceof CaptureMembershipLost) throw error;
        return undefined;
      }) : undefined;
    let recorded: ImmediateApproval | undefined;
    if (immediate && !duplicateApproval && approval && settings.publicClassificationReady === true) {
      attemptedWrite = true;
      const result = await recordDeviceApproval(db, transaction, command, claims[0], branch ?? ledger, membershipGeneration, key,
        { messageId, fingerprint }, nativeToken);
      if (result === "conflict") return result;
      recorded = result;
    }
    if (balance) {
      attemptedWrite = true;
      if (!recorded) enableCaptureWrites(transaction, householdId, key);
      await balance();
    }
    let result: SavedCapture["result"] = duplicateApproval ? "balance-only" : "queued";
    if (recorded && token) result = recorded.quickEdit ?? "recorded";
    else if (recorded && pending && approval) result = queueQuickEdit(transaction, pending, approval, envelope.observedAt);
    const createdAt = Timestamp.now();
    const paymentPending = envelope.paymentObservation && !duplicateApproval && !recorded;
    const balancePending = envelope.balanceObservation && !balance;
    const receipt = { householdId, messageId, createdAt, fingerprint, membershipGeneration };
    if (paymentPending || balancePending) {
      // 이미 반영한 분기는 다시 보내지 않습니다. 예외만 기기 공개키로 봉인합니다.
      const { paymentObservation: _payment, ...balanceOnly } = envelope;
      const { balanceObservation: _balance, ...paymentOnly } = envelope;
      const message = !paymentPending ? { actor, rootIdempotencyKey, envelope: balanceOnly }
        : balancePending || !envelope.balanceObservation ? command : { ...command, envelope: paymentOnly };
      const { packet } = sealInboxMessage(key, householdId, messageId, message);
      const proof = deviceCaptureProof(householdId, messageId, membershipGeneration, key, packet, JSON.stringify(message));
      transaction.create(target, { ...receipt, status: "stored", retryAt: createdAt.toMillis(), proof, packet });
      if (paymentPending && dedup) transaction.create(dedup, { messageId });
    } else if (!recorded || envelope.balanceObservation) {
      // 잔액 전용·복합 요청은 원장 분기 ID와 별도로 원래 요청 ID를 보존합니다.
      transaction.create(target, { ...receipt, status: "applied", expiresAt: firestoreTtlAfter(createdAt.toDate()) });
    }
    transaction.set(root.collection("deviceSignals").doc("captures"), { changedAt: createdAt }, { merge: true });
    return { recorded, result };
  });
  const saved = await commit(true).catch(error => {
    if (!attemptedWrite || error instanceof CaptureMembershipLost) throw error;
    // 원자적 저장 실패 시 권한·중복 판정부터 다시 수행하여 미처리 내역을 보존합니다.
    return commit(false);
  });
  if (typeof saved === "string") return saved;
  if (saved.recorded && notify && (ios || saved.recorded.forwardToFamily)) {
    try { await notify(householdId, saved.recorded); }
    catch {
      // 당일 정산을 이미 마친 앱에도 알림 재시도를 요청합니다. 신호가 유실돼도 발송 이벤트는 남습니다.
      await root.collection("deviceSignals").doc("captures").set({
        notificationRetry: randomUUID(), changedAt: Timestamp.now(),
      }, { merge: true }).catch(() => undefined);
    }
  }
  // 커밋·가족 알림을 기다리는 동안 표시 기한이 지났다면 승인만 남깁니다.
  if (typeof saved.result === "object" && !quickEditAvailable(envelope.observedAt)) return "recorded";
  return saved.result;
}
