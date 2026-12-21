import type { DocumentSnapshot, Firestore, Transaction } from "firebase-admin/firestore";
import { memberCapabilities, membershipGeneration, sha256 } from "../access/firebaseAccessPersistence";
import { FirebaseHouseholdCommandMembershipAdapter } from "../commands/firebaseHouseholdCommandInfrastructure";
import { matchesDevicePilot } from "./devicePilot";

export class DeviceRequestError extends Error {
  constructor(readonly code: "invalid-argument" | "permission-denied" | "failed-precondition") {
    super(code);
  }
}

export function invalid(): never { throw new DeviceRequestError("invalid-argument"); }

export function deviceRequest(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || keys.some(key => !Object.prototype.hasOwnProperty.call(value, key))) invalid();
  return value as Record<string, unknown>;
}

export function validDeviceId(part: unknown): part is string {
  return typeof part === "string" && !!part.trim() && part.length <= 256 && !/[/\x00]/.test(part) && part !== "." && part !== "..";
}

/** 권한과 해당 기기 작업의 설정은 한 트랜잭션에서 읽습니다. 요청 간에는 재사용하지 않습니다. */
export async function readDeviceAccess(
  db: Firestore, transaction: Transaction, householdId: string, uid: string, memberId: string, action: string,
) {
  if (!validDeviceId(uid) || !validDeviceId(householdId) || !validDeviceId(memberId)) invalid();
  const adapter = new FirebaseHouseholdCommandMembershipAdapter(db);
  const root = db.collection("households").doc(householdId);
  const [config, house, binding, profile, claim] = await transaction.getAll(
    db.doc("operations/devicePrivacyPilot"), root, root.collection("memberships").doc(uid),
    root.collection("members").doc(memberId), adapter.claimReference(uid));
  const data = house.data();
  if (!matchesDevicePilot(householdId, config.data(), data) || data?.householdId !== householdId) {
    throw new DeviceRequestError("permission-denied");
  }
  const caller = await checkDeviceMember(adapter, transaction, householdId, uid, memberId, action, binding, profile, claim);
  return { config, root, binding, claim, adapter, caller };
}

export async function checkDeviceMember(
  adapter: FirebaseHouseholdCommandMembershipAdapter, transaction: Transaction, householdId: string,
  uid: string, memberId: string, action: string, binding: DocumentSnapshot, profile: DocumentSnapshot, claim: DocumentSnapshot,
) {
  const member = binding.data();
  const person = profile.data();
  // 장기 키 전달에는 구형 membership 단독 조회를 허용하지 않습니다.
  if ((action === "enroll" || action === "pair") && !claim.exists) throw new DeviceRequestError("permission-denied");
  const actor = await adapter.resolveActor({ principalUid: uid, householdId }, { transaction, claim });
  const write = ["enroll", "pair", "visit", "apply", "settle", "inbox", "nativeQuickEdit"].includes(action);
  const canAccess = (capabilities: readonly string[]) => capabilities.includes("household.read") &&
    (!write || capabilities.includes("household.write"));
  if (actor.kind !== "active" || actor.actor.actingMemberId !== memberId ||
      !canAccess(actor.actor.capabilities) || !canAccess(memberCapabilities(member)) ||
      member?.lifecycleState !== "active" || member.status !== "active" || member.principalUid !== uid ||
      member.householdId !== householdId || member.memberId !== memberId ||
      person?.lifecycleState !== "active" || person.linkedPrincipalUid !== uid ||
      person.householdId !== householdId || person.memberId !== memberId) {
    throw new DeviceRequestError("permission-denied");
  }
  if (action !== "pair") return;
  // 동일 계정이 탈퇴 후 다시 가입해도 이전 연결은 이어지지 않습니다.
  const generations = [claim, binding, profile].map(snap => membershipGeneration(snap).membershipGeneration);
  if (generations.some(value => !value)) throw new DeviceRequestError("permission-denied");
  return { principalUid: uid, memberId, generation: sha256(JSON.stringify(generations)) };
}
