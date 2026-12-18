import { Timestamp, type DocumentReference, type Transaction } from "firebase-admin/firestore";
import { issueInvitationCode, sha256 } from "../access/firebaseAccessPersistence";
import type { FirebaseHouseholdCommandMembershipAdapter } from "../commands/firebaseHouseholdCommandInfrastructure";
import { parseDevicePublicKey } from "./devicePilot";
import { checkDeviceMember, DeviceRequestError, invalid, validDeviceId } from "./devicePilotAccess";

const lifetime = 5 * 60_000;
type Participant = { principalUid: string; memberId: string; generation: string };

export function pairingFields(step: unknown) {
  switch (step) {
    case "issue": return ["step"];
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

/** 서버는 상대의 공개키와 기기에서 이미 감싼 봉투만 중계합니다. */
export async function pairDevice(
  tx: Transaction, root: DocumentReference, adapter: FirebaseHouseholdCommandMembershipAdapter,
  caller: Participant, request: Record<string, unknown>,
) {
  const action = "pair";
  const { step, keyId, devicePublicKey, wrappedKey } = request;
  const code = step === "issue" ? issueInvitationCode() : request.code;
  if (typeof code !== "string" || !/^[A-HJ-NP-Z2-9]{8}$/.test(code)) invalid();
  if ((step === "send" || step === "receive") && (typeof keyId !== "string" || !/^[a-f0-9]{64}$/.test(keyId))) invalid();
  if (step === "send" && !validEnvelope(wrappedKey)) invalid();
  const pairs = root.collection("devicePairings");
  const codeHash = sha256(JSON.stringify(["device-pair-v1", root.id, code]));
  const matches = await tx.get(pairs.where("codeHash", "==", codeHash).limit(2));
  const now = Date.now();
  if (step === "issue") {
    if (!matches.empty) expired();
    const expiresAt = Timestamp.fromMillis(now + lifetime);
    // 같은 발급 계정의 이전 코드와 아직 전달되지 않은 봉투를 함께 무효화합니다.
    tx.set(pairs.doc(sha256(caller.principalUid)), {
      issuer: caller, codeHash, issuedAt: Timestamp.fromMillis(now), expiresAt,
    });
    return { action, step, code, expiresAt: expiresAt.toDate().toISOString() } as const;
  }
  if (matches.size !== 1) expired();
  const doc = matches.docs[0];
  const { issuer, target, issuedAt, expiresAt, envelope } = doc.data();
  if (!(issuedAt instanceof Timestamp) || !(expiresAt instanceof Timestamp) ||
      expiresAt.toMillis() - issuedAt.toMillis() !== lifetime ||
      issuedAt.toMillis() > now || expiresAt.toMillis() <= now) expired();

  async function verifyPeer(peer: Participant) {
    if (!validDeviceId(peer?.principalUid) || !validDeviceId(peer.memberId)) denied();
    if (same(peer, caller)) return;
    const { principalUid: uid, memberId } = peer;
    const [binding, profile, claim] = await tx.getAll(root.collection("memberships").doc(uid),
      root.collection("members").doc(memberId), adapter.claimReference(uid));
    const current = await checkDeviceMember(adapter, tx, root.id, uid, memberId, "pair", binding, profile, claim);
    if (!current || !same(peer, current)) denied();
    if (expiresAt.toMillis() <= Date.now()) expired();
  }

  if (step === "claim") {
    if (target || envelope) expired();
    let key;
    try { key = parseDevicePublicKey(devicePublicKey); } catch { return invalid(); }
    await verifyPeer(issuer);
    tx.update(doc.ref, { target: { ...caller, devicePublicKey, keyId: key.keyId } });
    return { action, step } as const;
  }
  if (step === "receive") {
    if (!target || !same(target, caller) || target.keyId !== keyId) denied();
    await verifyPeer(issuer);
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
  if (target) await verifyPeer(target);
  if (step === "poll") {
    return { action, step, target: target ? {
      principalUid: target.principalUid, memberId: target.memberId, devicePublicKey: target.devicePublicKey, keyId: target.keyId,
    } : null } as const;
  }
  if (step !== "send" || !target || target.keyId !== keyId) expired();
  tx.update(doc.ref, { envelope: wrappedKey });
  return { action, step } as const;
}
