import { createHash, randomBytes } from "node:crypto";
import { FieldPath, Timestamp, type Firestore } from "firebase-admin/firestore";
import { FirebaseHouseholdCommandMembershipAdapter } from "../commands/firebaseHouseholdCommandInfrastructure";
import { memberCapabilities } from "../access/firebaseAccessPersistence";
import { parseLocalDate, resolveSeoulMonthBoundary } from "../../../platform/shared-kernel/seoulDateTime";
import { matchesDevicePilot, parseDevicePublicKey, sealDevicePayload } from "./devicePilot";
import { isDeviceOnlyHousehold, probeInbox, seal } from "./deviceOnly";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");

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
  if (action !== "visit" && action !== "page" && action !== "authorize" && action !== "probe" &&
      action !== "inbox" && action !== "apply" && action !== "settle" &&
      action !== "prepare" && action !== "confirm") invalid();
  const request = object(input, ["action", "householdId", "memberId",
    ...(action === "apply" ? ["messageId", "body"] : []),
    ...(action === "probe" || action === "prepare" ? ["publicKey"] : []),
    ...(action === "confirm" ? ["messageId", "proof"] : []),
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
    const write = action === "visit" || action === "apply" || action === "settle" || action === "inbox";
    const canAccess = (capabilities: readonly string[]) => capabilities.includes("household.read") &&
      (!write || capabilities.includes("household.write"));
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
    if (action === "prepare" || action === "confirm") {
      // 확인 기록은 본인 계정의 준비 여부만 나타낸다. 수신 공개키와 전환 설정은 여기서 바꾸지 않는다.
      const readiness = root.collection("deviceReadiness").doc(uid);
      const now = Date.now();
      if (action === "prepare") {
        if (typeof request.publicKey !== "string") invalid();
        const messageId = randomBytes(32).toString("hex");
        const proof = randomBytes(32).toString("hex");
        const body = JSON.stringify(["device-prepare-v1", householdId, messageId, proof]);
        let packet;
        try { packet = seal(request.publicKey, householdId, messageId, body).packet; }
        catch { return invalid(); }
        transaction.set(readiness, { memberId, messageId, proofHash: digest(proof),
          keyHash: digest(request.publicKey), expiresAt: Timestamp.fromMillis(now + 120_000) });
        return { action, messageId, packet } as const;
      }
      const { messageId, proof } = request;
      if (typeof messageId !== "string" || !/^[0-9a-f]{64}$/.test(messageId) ||
          typeof proof !== "string" || !/^[0-9a-f]{64}$/.test(proof)) invalid();
      const prior = (await transaction.get(readiness)).data();
      if (prior?.memberId !== memberId || prior.messageId !== messageId || prior.proofHash !== digest(proof) ||
          !(prior.expiresAt instanceof Timestamp) || prior.expiresAt.toMillis() <= now) {
        throw new DeviceRequestError("failed-precondition");
      }
      transaction.set(readiness, { memberId, keyHash: prior.keyHash, confirmedAt: Timestamp.fromMillis(now),
        expiresAt: Timestamp.fromMillis(now + 7 * 86400_000) });
      return { action, ready: true } as const;
    }
    if (action === "probe") {
      if (typeof request.publicKey !== "string") invalid();
      try { return { action, ...probeInbox(request.publicKey, householdId) } as const; }
      catch { return invalid(); }
    }
    if (action === "visit") return { action, householdId } as const;
    if (action === "inbox" || action === "apply" || action === "settle") {
      const settings = config.data();
      if (!isDeviceOnlyHousehold(householdId) || settings?.inboxReady !== true ||
          typeof settings.inboxPublicKey !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(settings.inboxPublicKey)) {
        throw new DeviceRequestError("failed-precondition");
      }
      if (action === "inbox") {
        const page = await transaction.get(root.collection("deviceCaptureInbox")
          .where("status", "==", "stored").orderBy("createdAt", "asc").limit(10));
        const rows = page.docs.map(doc => {
          const entry = doc.data();
          if (entry.householdId !== householdId || entry.messageId !== doc.id || !/^[a-f0-9]{64}$/.test(doc.id) ||
              !entry.packet || typeof entry.packet.ciphertext !== "string" || typeof entry.packet.iv !== "string" ||
              typeof entry.packet.ephemeral !== "string") throw new DeviceRequestError("failed-precondition");
          const { ephemeral, iv, ciphertext } = entry.packet;
          return { messageId: doc.id, packet: { ephemeral, iv, ciphertext } };
        });
        return { action, rows } as const;
      }
      if (action === "settle") return { action, householdId, memberId } as const;
      const { messageId, body } = request;
      if (typeof messageId !== "string" || !/^[a-f0-9]{64}$/.test(messageId) ||
          typeof body !== "string" || !body || Buffer.byteLength(body) > 750_000) invalid();
      return { action, householdId, memberId, messageId, body } as const;
    }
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
  }, action === "prepare" || action === "confirm" ? { readOnly: false } : { readOnly: true });
}
