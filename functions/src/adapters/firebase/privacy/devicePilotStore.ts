import { FieldPath, type Firestore } from "firebase-admin/firestore";
import { FirebaseHouseholdCommandMembershipAdapter } from "../commands/firebaseHouseholdCommandInfrastructure";
import { memberCapabilities } from "../access/firebaseAccessPersistence";
import { parseLocalDate, resolveSeoulMonthBoundary } from "../../../platform/shared-kernel/seoulDateTime";
import { matchesDevicePilot, parseDevicePublicKey, sealDevicePayload } from "./devicePilot";
import { probeInbox } from "./deviceOnly";

export class DeviceRequestError extends Error {
  constructor(readonly code: "invalid-argument" | "permission-denied" | "failed-precondition") {
    super(code);
  }
}

function invalid(): never { throw new DeviceRequestError("invalid-argument"); }

function object(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || keys.some(key => !Object.prototype.hasOwnProperty.call(value, key))) invalid();
  return value as Record<string, unknown>;
}

export async function accessDevicePilot(db: Firestore, uid: string, input: unknown) {
  const action = (input as { action?: unknown } | null)?.action;
  if (action !== "visit" && action !== "page" && action !== "authorize" && action !== "probe") invalid();
  const request = object(input, ["action", "householdId", "memberId",
    ...(action === "probe" ? ["publicKey"] : []),
    ...(action === "page" ? ["after", "devicePublicKey"] : [])]);
  const { householdId, memberId, after } = request;
  for (const part of [uid, householdId, memberId]) {
    if (typeof part !== "string" || !part.trim() || part.length > 256 || /[/\x00]/.test(part) || part === "." || part === "..") invalid();
  }
  if (typeof householdId !== "string" || typeof memberId !== "string") invalid();
  if (action === "page" && (typeof after !== "string" || (after && parseLocalDate(after).kind !== "success"))) invalid();

  const adapter = new FirebaseHouseholdCommandMembershipAdapter(db);
  const root = db.collection("households").doc(householdId);
  return db.runTransaction(async transaction => {
    const [config, house, binding, profile, claim] = await transaction.getAll(
      db.doc("operations/devicePrivacyPilot"), root, root.collection("memberships").doc(uid),
      root.collection("members").doc(memberId), adapter.claimReference(uid));
    const member = binding.data();
    const person = profile.data();
    const data = house.data();
    const actor = await adapter.resolveActor({ principalUid: uid, householdId }, { transaction, claim });
    const canAccess = (capabilities: readonly string[]) => capabilities.includes("household.read") &&
      (action !== "visit" || capabilities.includes("household.write"));
    if (!matchesDevicePilot(householdId, config.data(), data) || data?.householdId !== householdId ||
        actor.kind !== "active" || actor.actor.actingMemberId !== memberId ||
        !canAccess(actor.actor.capabilities) || !canAccess(memberCapabilities(member)) ||
        member?.lifecycleState !== "active" || member.status !== "active" || member.principalUid !== uid ||
        member.householdId !== householdId || member.memberId !== memberId ||
        person?.lifecycleState !== "active" || person.linkedPrincipalUid !== uid ||
        person.householdId !== householdId || person.memberId !== memberId) {
      throw new DeviceRequestError("permission-denied");
    }
    // 등록 기기는 매 묶음의 읽기 권한만 확인한다. 키 조회와 정산을 실행하지 않는다.
    if (action === "authorize") return { action, householdId, memberId, principalUid: uid } as const;
    if (action === "probe") {
      if (typeof request.publicKey !== "string") invalid();
      try { return { action, ...probeInbox(request.publicKey, householdId) } as const; }
      catch { return invalid(); }
    }
    if (action === "visit") return { action, householdId } as const;
    let pilot;
    try { pilot = parseDevicePublicKey(request.devicePublicKey); } catch { return invalid(); }
    // 날짜가 누락되거나 손상된 마감도 건너뛰지 않도록 문서 ID를 기준으로 넘깁니다.
    const query = root.collection("deviceAssetClosings").orderBy(FieldPath.documentId()).limit(10);
    const page = await transaction.get(after ? query.startAfter(after) : query);
    const rows = page.docs.map(doc => {
      const { localDate, closing } = doc.data();
      if (doc.id !== localDate || parseLocalDate(doc.id).kind !== "success" || closing?.localDate !== doc.id ||
          Object.keys(closing).length !== 6 || typeof closing.sourceCheckpoint !== "string" || !closing.sourceCheckpoint ||
          typeof closing.calculatedAt !== "string" || !Number.isFinite(Date.parse(closing.calculatedAt)) ||
          resolveSeoulMonthBoundary({ instant: closing.calculatedAt, zoneId: "Asia/Seoul" }).localDate !== doc.id ||
          !Array.isArray(closing.assets) || !Array.isArray(closing.typeKeys) || !closing.ownerDisplayNames ||
          typeof closing.ownerDisplayNames !== "object" || Array.isArray(closing.ownerDisplayNames)) {
        throw new DeviceRequestError("failed-precondition");
      }
      return { localDate: doc.id, sealed: sealDevicePayload(pilot, householdId, "asset-closing:" + doc.id, closing) };
    });
    return { action, rows } as const;
  }, { readOnly: true });
}
