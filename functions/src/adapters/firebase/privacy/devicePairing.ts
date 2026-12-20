import { Timestamp, type DocumentData, type DocumentReference, type Firestore, type Transaction } from "firebase-admin/firestore";
import { issueInvitationCode, sha256 } from "../access/firebaseAccessPersistence";
import { FirebaseHouseholdCommandMembershipAdapter } from "../commands/firebaseHouseholdCommandInfrastructure";
import { matchesDevicePilot, parseDevicePublicKey } from "./devicePilot";
import { checkDeviceMember, deviceRequest, DeviceRequestError, invalid, validDeviceId } from "./devicePilotAccess";

const lifetime = 5 * 60_000;
type Participant = { principalUid: string; memberId: string; generation: string };

export function pairingFields(step: unknown) {
  switch (step) {
    case "issue": case "invite": return ["step"];
    case "approve": return ["step", "code", "principalUid"];
    case "claim": return ["step", "code", "devicePublicKey"];
    case "send": return ["step", "code", "keyId", "wrappedKey"];
    case "receive": return ["step", "code", "keyId"];
    case "poll": case "cancel": return ["step", "code"];
    default: return invalid();
  }
}

function denied(): never { throw new DeviceRequestError("permission-denied"); }
function expired(): never { throw new DeviceRequestError("failed-precondition"); }

function same(a: Participant, b: Participant) {
  return a?.principalUid === b.principalUid && a.memberId === b.memberId && a.generation === b.generation;
}

function validEnvelope(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9+/]{512}$/.test(value);
}

function validPeriod({ issuedAt, expiresAt }: DocumentData) {
  const now = Date.now();
  return issuedAt instanceof Timestamp && expiresAt instanceof Timestamp &&
    expiresAt.toMillis() - issuedAt.toMillis() === lifetime &&
    issuedAt.toMillis() <= now && expiresAt.toMillis() > now;
}

async function verifyPeer(
  tx: Transaction, root: DocumentReference, adapter: FirebaseHouseholdCommandMembershipAdapter,
  peer: Participant, expiresAt: Timestamp,
) {
  if (!validDeviceId(peer?.principalUid) || !validDeviceId(peer.memberId)) denied();
  const { principalUid: uid, memberId } = peer;
  const [binding, profile, claim] = await tx.getAll(root.collection("memberships").doc(uid),
    root.collection("members").doc(memberId), adapter.claimReference(uid));
  const current = await checkDeviceMember(adapter, tx, root.id, uid, memberId, "pair", binding, profile, claim);
  if (!current || !same(peer, current)) denied();
  if (expiresAt.toMillis() <= Date.now()) expired();
}

// 가입 전에는 가구 ID를 받지 않습니다. 단일 적용 가구의 통합 코드만 찾고 발급자의 현재 권한을 확인합니다.
export async function findDeviceInvitation(db: Firestore, tx: Transaction, invitationHash: string) {
  const config = await tx.get(db.doc("operations/devicePrivacyPilot"));
  const id = config.data()?.householdId;
  if (!validDeviceId(id)) return;
  const root = db.collection("households").doc(id);
  const matches = await tx.get(root.collection("devicePairings").where("invitationHash", "==", invitationHash).limit(2));
  if (matches.size !== 1) return;
  const doc = matches.docs[0];
  const pair = doc.data();
  if (!validPeriod(pair) || pair.target || pair.envelope || pair.joinedMemberId) return;
  const house = await tx.get(root);
  if (!matchesDevicePilot(id, config.data(), house.data()) || house.data()?.householdId !== id) return;
  const adapter = new FirebaseHouseholdCommandMembershipAdapter(db);
  await verifyPeer(tx, root, adapter, pair.issuer, pair.expiresAt);
  return { root, ref: doc.ref, pair };
}

export async function requestInvitation(db: Firestore, uid: string, input: unknown, email?: string) {
  const { action, code, memberName } = deviceRequest(input, ["action", "code", "memberName"]);
  if (action !== "invitation" || !validDeviceId(uid) || typeof code !== "string" || !/^[A-HJ-NP-Z2-9]{8}$/.test(code) ||
      typeof memberName !== "string" || !memberName.trim() || memberName.length > 100) invalid();
  const invitationHash = sha256(code);
  return db.runTransaction(async tx => {
    const ordinary = await tx.get(db.collection("householdInvitations").doc(invitationHash));
    if (ordinary.exists) return { action, state: "standard" } as const;
    const invite = await findDeviceInvitation(db, tx, invitationHash);
    if (!invite) expired();
    const { root, ref, pair } = invite;
    const adapter = new FirebaseHouseholdCommandMembershipAdapter(db);
    const [claim, binding] = await tx.getAll(adapter.claimReference(uid), root.collection("memberships").doc(uid));
    if (claim.exists || binding.exists) denied();
    const name = memberName.trim();
    if (pair.applicant) {
      if (pair.applicant.principalUid !== uid || pair.applicant.memberName !== name) denied();
    } else {
      tx.update(ref, { applicant: { principalUid: uid, memberName: name, ...(email ? { email } : {}) } });
    }
    return { action, state: pair.approved === true ? "approved" : "pending",
      expiresAt: pair.expiresAt.toDate().toISOString() as string } as const;
  });
}

/** 서버는 상대의 공개키와 기기에서 이미 감싼 봉투만 중계합니다. */
export async function pairDevice(
  tx: Transaction, root: DocumentReference, adapter: FirebaseHouseholdCommandMembershipAdapter,
  caller: Participant, request: Record<string, unknown>,
) {
  const action = "pair";
  const { step, keyId, devicePublicKey, wrappedKey } = request;
  const issuing = step === "issue" || step === "invite";
  const code = issuing ? issueInvitationCode() : request.code;
  if (typeof code !== "string" || !/^[A-HJ-NP-Z2-9]{8}$/.test(code)) invalid();
  if ((step === "send" || step === "receive") && (typeof keyId !== "string" || !/^[a-f0-9]{64}$/.test(keyId))) invalid();
  if (step === "send" && !validEnvelope(wrappedKey)) invalid();
  const pairs = root.collection("devicePairings");
  const codeHash = sha256(JSON.stringify(["device-pair-v1", root.id, code]));
  const matches = await tx.get(pairs.where("codeHash", "==", codeHash).limit(2));
  const now = Date.now();
  if (issuing) {
    if (!matches.empty) expired();
    const invitationHash = sha256(code);
    if (step === "invite" && (await tx.get(root.firestore.collection("householdInvitations").doc(invitationHash))).exists) expired();
    const expiresAt = Timestamp.fromMillis(now + lifetime);
    // 같은 발급 계정의 이전 코드와 아직 전달되지 않은 봉투를 함께 무효화합니다.
    tx.set(pairs.doc(sha256(caller.principalUid)), {
      issuer: caller, codeHash, issuedAt: Timestamp.fromMillis(now), expiresAt,
      ...(step === "invite" ? { invitationHash } : {}),
    });
    return { action, step, code, expiresAt: expiresAt.toDate().toISOString() } as const;
  }
  if (matches.size !== 1) expired();
  const doc = matches.docs[0];
  const { issuer, target, expiresAt, envelope, applicant, approved, joinedMemberId } = doc.data();
  if (!validPeriod(doc.data())) expired();
  const verify = (peer: Participant) => same(peer, caller) ? undefined : verifyPeer(tx, root, adapter, peer, expiresAt);

  if (step === "claim") {
    if (target || envelope) expired();
    if (applicant && (approved !== true || applicant.principalUid !== caller.principalUid ||
        joinedMemberId !== caller.memberId)) denied();
    let key;
    try { key = parseDevicePublicKey(devicePublicKey); } catch { return invalid(); }
    await verify(issuer);
    tx.update(doc.ref, { target: { ...caller, devicePublicKey, keyId: key.keyId } });
    return { action, step } as const;
  }
  if (step === "receive") {
    if (!target || !same(target, caller) || target.keyId !== keyId) denied();
    await verify(issuer);
    if (envelope === undefined) return { action, step, wrappedKey: null } as const;
    if (!validEnvelope(envelope)) expired();
    tx.delete(doc.ref);
    return { action, step, wrappedKey: envelope } as const;
  }
  if (!same(issuer, caller)) denied();
  if (step === "cancel") {
    tx.delete(doc.ref);
    return { action, step } as const;
  }
  if (envelope !== undefined) expired();
  if (step === "approve") {
    if (target || !applicant || !validDeviceId(request.principalUid) || applicant.principalUid !== request.principalUid) denied();
    tx.update(doc.ref, { approved: true });
    return { action, step } as const;
  }
  if (target) await verify(target);
  if (step === "poll") {
    if (applicant && approved !== true) return { action, step, target: null, applicant } as const;
    return { action, step, target: target ? {
      principalUid: target.principalUid, memberId: target.memberId, devicePublicKey: target.devicePublicKey, keyId: target.keyId,
    } : null } as const;
  }
  if (step !== "send" || !target || target.keyId !== keyId) expired();
  tx.update(doc.ref, { envelope: wrappedKey });
  return { action, step } as const;
}
