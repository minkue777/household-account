import { FieldValue, type DocumentData, type DocumentReference, type Firestore, type Transaction } from "firebase-admin/firestore";
import { CaptureMembershipLost } from "../../../contexts/payment-capture/android-payment-ingestion/application/ports/in/captureAuthorizationInputPort";
import type { CaptureTransactionBranchResult } from "../../../contexts/payment-capture/android-payment-ingestion/application/ports/in/captureBranchSubmissionInputPort";
import type {
  CaptureSubmissionCommand, CaptureSubmissionOutcome,
} from "../../../contexts/payment-capture/android-payment-ingestion/application/ports/in/captureSubmissionInputPort";
import { isDeviceOnlyHousehold } from "../privacy/deviceOnly";
import { firestoreTtlAfter } from "../shared/firestoreTtl";
import { membershipGeneration, sha256 } from "../access/firebaseAccessPersistence";
import { matchesDevicePilot } from "../privacy/devicePilot";
import { deterministicIds, incomingApprovalFingerprint } from "./captureLedgerIdentity";
import { approvalFields, unchangedApproval } from "./deviceQuickEdits";
import { deviceCaptureMessageId, deviceCaptureProof, requireCaptureMember, validCaptureId } from "./deviceCapture";
import { FirebaseCaptureMembershipResolver, FirebaseCaptureWriteAccess } from "./firebaseCaptureMembershipResolver";

export interface DeviceReplayActor {
  principalUid: string;
  householdId: string;
  actingMemberId: string;
  membershipGeneration?: string;
}

export interface DeviceReplayInput {
  messageId: string;
  payload: string;
}

export interface DeviceReplayResult {
  status: "applied" | "duplicate" | "retryable" | "held";
  transactionId?: string;
}

class SenderMembershipEnded extends CaptureMembershipLost {
  constructor(readonly alreadyHeld: boolean) { super(); }
}

// 완료 후에는 같은 원문에 대한 재시도만 인정합니다. 이전 형식은 봉인된 원문으로 검증합니다.
function matchesInput(row: DocumentData, householdId: string, key: string, input: DeviceReplayInput) {
  if (row.householdId !== householdId || row.messageId !== input.messageId ||
      !["stored", "applied", "held"].includes(row.status)) return false;
  if (!row.packet) return row.status === "applied" && row.inputDigest === sha256(input.payload);
  return row.proof === deviceCaptureProof(householdId, input.messageId, row.membershipGeneration,
    key, row.packet, input.payload);
}

// 발신자는 수신 시점의 회원이고 실행자는 현재 앱을 연 회원이다. 각 쓰기 트랜잭션에서
// 두 사람의 소속과 권한을 확인하며 거래의 작성자·카드·규칙은 항상 발신자 기준이다.
export class DeviceReplayAccess extends FirebaseCaptureWriteAccess {
  constructor(
    private readonly db: Firestore,
    private readonly resolver: FirebaseCaptureMembershipResolver,
    private readonly caller: DeviceReplayActor,
    private readonly sender: CaptureSubmissionCommand["actor"],
    readonly target: DocumentReference,
    private readonly input: DeviceReplayInput,
  ) {
    super(resolver, sender);
  }

  override async read(transaction: Transaction, receipt: DocumentReference, ...others: DocumentReference[]) {
    const { householdId, principalUid, actingMemberId, membershipGeneration: callerGeneration } = this.caller;
    const { principalId, actingMemberId: senderMemberId } = this.sender;
    const same = principalUid === principalId && senderMemberId === actingMemberId;
    const house = this.db.collection("households").doc(householdId);
    const guards = [
      this.db.doc("operations/devicePrivacyPilot"), house,
      house.collection("memberships").doc(principalId), house.collection("members").doc(senderMemberId!),
      ...(same ? [] : [house.collection("memberships").doc(principalUid), house.collection("members").doc(actingMemberId)]),
      ...(principalUid === principalId ? [] : [this.resolver.claimReference(principalUid)]),
    ];
    const [origin, ...docs] = await transaction.getAll(this.resolver.claimReference(principalId), receipt, ...others,
      ...(receipt.path === this.target.path ? [] : [this.target]), ...guards);
    const [config, root, binding, profile, executor, person, claim] = docs.splice(-guards.length);
    const row = (receipt.path === this.target.path ? docs[0] : docs.pop()!).data();
    const settings = config.data();
    if (!isDeviceOnlyHousehold(householdId) || !matchesDevicePilot(householdId, settings, root.data()) ||
        root.data()?.householdId !== householdId || settings?.inboxReady !== true ||
        typeof settings.inboxPublicKey !== "string" || !row || row.membershipGeneration !== this.membershipGeneration ||
        !matchesInput(row, householdId, settings.inboxPublicKey, this.input)) throw new CaptureMembershipLost();
    const current = await this.resolver.resolve(principalUid, undefined, { claim: claim ?? origin, transaction });
    if (current.kind !== "active" || current.householdId !== householdId ||
        current.memberId !== actingMemberId || current.membershipGeneration !== callerGeneration) throw new CaptureMembershipLost();
    requireCaptureMember(householdId, principalUid, actingMemberId, (executor ?? binding).data(), (person ?? profile).data());
    // 호출자와 봉투가 모두 유효해야 보류할 수 있다. 일시적 읽기 오류는 탈퇴로 간주하지 않는다.
    const ended = !origin.exists || membershipGeneration(origin).membershipGeneration !== this.membershipGeneration ||
      [origin, binding, profile].some(snapshot => {
        const member = snapshot.data();
        return !member || member.status === "removed" || member.lifecycleState === "removed" ||
          member.lifecycleState === "deleted" || member.removedAt != null || member.deletedAt != null;
      });
    if (row.status === "held" || (row.status === "stored" && ended)) throw new SenderMembershipEnded(row.status === "held");
    await this.verifySender(transaction, origin, docs[0]);
    requireCaptureMember(householdId, principalId, senderMemberId!, binding.data(), profile.data());
    return docs;
  }

  async check(transaction: Transaction) {
    return (await this.read(transaction, this.target))[0].data()!.status;
  }
}

// 승인과 함께 저장한 서버 전용 표시만 신뢰합니다. 기기 연결 전에 카드나 규칙이 바뀌어도
// 승인 당시의 거래를 그대로 쓰고, 이미 편집·삭제된 지출의 알림이나 퀵에딧은 재생하지 않습니다.
async function recordedApproval(
  tx: Transaction, db: Firestore, householdId: string, command: CaptureSubmissionCommand,
): Promise<CaptureTransactionBranchResult> {
  const fingerprint = incomingApprovalFingerprint(command);
  if (!fingerprint) throw new Error("DEVICE_CAPTURE_INVALID");
  const { transactionId, captureLineageId } = deterministicIds(householdId, fingerprint);
  const [snapshot] = await tx.getAll(db.doc(`households/${householdId}/ledgerTransactions/${transactionId}`), {
    fieldMask: approvalFields,
  });
  const current = snapshot.data();
  if (!unchangedApproval(current, householdId, captureLineageId)) {
    return { kind: "rejected", code: "DEVICE_APPROVAL_CHANGED" };
  }
  return { kind: "recorded", transactionId, captureLineageId, aggregateVersion: 1, editable: true };
}

export async function applyDeviceCapture(
  db: Firestore, caller: DeviceReplayActor, input: DeviceReplayInput,
  submit: (command: CaptureSubmissionCommand, access: DeviceReplayAccess, recorded?: CaptureTransactionBranchResult) => Promise<CaptureSubmissionOutcome>,
): Promise<DeviceReplayResult> {
  const { householdId, principalUid, actingMemberId } = caller;
  if (!validCaptureId(householdId) || !isDeviceOnlyHousehold(householdId) ||
      !validCaptureId(principalUid) || !validCaptureId(actingMemberId)) throw new CaptureMembershipLost();
  if (typeof input?.messageId !== "string" || !/^[a-f0-9]{64}$/.test(input.messageId) ||
      typeof input.payload !== "string" || !input.payload || input.payload.length > 1_048_576) {
    throw new Error("DEVICE_CAPTURE_INVALID");
  }
  const root = db.collection("households").doc(householdId);
  const resolver = new FirebaseCaptureMembershipResolver(db);
  const [legacy, receipt, config, claim] = await db.getAll(
    root.collection("deviceCaptureInbox").doc(input.messageId),
    root.collection("captureSubmissionReceipts").doc(input.messageId),
    db.doc("operations/devicePrivacyPilot"), resolver.claimReference(principalUid));
  const snapshot = legacy.exists ? legacy : receipt;
  const target = snapshot.ref;
  const row = snapshot.data();
  const generation = row?.membershipGeneration;
  const key = config.data()?.inboxPublicKey;
  const current = membershipGeneration(claim);
  if (!current.membershipGeneration || (caller.membershipGeneration !== undefined && current.membershipGeneration !== caller.membershipGeneration) ||
      !row || typeof generation !== "string" || typeof key !== "string" ||
      !matchesInput(row, householdId, key, input)) {
    throw new CaptureMembershipLost();
  }
  // 서버 전용 문서에 결합된 원래 문자열만 JSON으로 연다. 단말이 구성한 명령은 받지 않는다.
  const command: CaptureSubmissionCommand = JSON.parse(input.payload);
  const actor = command.actor;
  if (actor.householdId !== householdId || !validCaptureId(actor.principalId) ||
      !validCaptureId(actor.actingMemberId) || deviceCaptureMessageId(command) !== input.messageId ||
      (actor.membershipGeneration && actor.membershipGeneration !== generation)) throw new CaptureMembershipLost();
  const sender = { ...actor, membershipGeneration: generation };
  const access = new DeviceReplayAccess(db, resolver, { ...caller, membershipGeneration: current.membershipGeneration },
    sender, target, input);
  // 원장이 확정한 중복 키는 유지합니다. 처리 중에만 쓰는 예약은 해당 요청이 끝날 때 함께 해제합니다.
  async function releaseReservation(tx: Transaction) {
    const fingerprint = incomingApprovalFingerprint(command);
    if (!fingerprint) return;
    const reservation = root.collection("deviceCaptureDedup").doc(fingerprint);
    if ((await tx.get(reservation)).data()?.messageId === input.messageId) tx.delete(reservation);
  }
  const { status, recorded } = await db.runTransaction(async tx => {
    let status: "stored" | "applied";
    try {
      status = await access.check(tx);
    } catch (error) {
      if (!(error instanceof SenderMembershipEnded)) throw error;
      if (!error.alreadyHeld) {
        await releaseReservation(tx);
        tx.update(target, { status: "held", holdReason: "sender-membership-ended", ...(legacy.exists ? {} : { retryAt: 0 }) });
      }
      return { status: "held" };
    }
    const recorded = status === "stored" && row.approvalRecorded === true
      ? await recordedApproval(tx, db, householdId, command) : undefined;
    return { status, recorded };
  });
  if (status === "held") return { status: "held" };
  if (status === "applied") return { status: "duplicate" };
  const outcome = await submit({ ...command, actor: sender }, access, recorded);
  if (outcome.kind === "conflict") throw new Error(outcome.code);
  if (outcome.kind !== "success") throw new CaptureMembershipLost();
  const result = outcome.value;
  if (result.completion !== "terminal") return { status: "retryable" };
  // 중단되면 원장의 기존 멱등 영수증으로 이어서 처리한다. 동시 실행 중 한 요청만 결과를 받는다.
  const applied = await db.runTransaction(async transaction => {
    if (await access.check(transaction) === "applied") return false;
    await releaseReservation(transaction);
    transaction.update(target, {
      status: "applied", appliedAt: FieldValue.serverTimestamp(),
      ...(legacy.exists ? {} : { retryAt: 0, expiresAt: firestoreTtlAfter(new Date()) }),
      inputDigest: sha256(input.payload), packet: FieldValue.delete(), proof: FieldValue.delete(),
    });
    return true;
  });
  if (!applied) return { status: "duplicate" };
  const payment = result.transactionResult;
  const age = Date.now() - Date.parse(command.envelope.observedAt);
  if (row.directQuickEdit !== true && actor.principalId === principalUid && command.envelope.originChannel === "android-notification" &&
      command.envelope.paymentObservation?.observationType === "approval" && payment?.kind === "created" &&
      payment.editable && age >= 0 && age <= 60_000) return { status: "applied", transactionId: payment.transactionId };
  return { status: "applied" };
}
