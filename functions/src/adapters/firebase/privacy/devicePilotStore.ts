import { FieldValue, type Firestore } from "firebase-admin/firestore";
import { FirebaseHouseholdCommandMembershipAdapter } from "../commands/firebaseHouseholdCommandInfrastructure";
import { memberCapabilities } from "../access/firebaseAccessPersistence";
import { parseLocalDate } from "../../../platform/shared-kernel/seoulDateTime";
import { matchesDevicePilot, parseDevicePublicKey } from "./devicePilot";

export class DeviceRequestError extends Error {
  constructor(readonly code: "invalid-argument" | "permission-denied" | "failed-precondition" | "already-exists") {
    super(code);
  }
}

function invalid(): never { throw new DeviceRequestError("invalid-argument"); }

function object(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || keys.some(key => !Object.prototype.hasOwnProperty.call(value, key))) invalid();
  return value as Record<string, unknown>;
}

function bytes(value: unknown, min: number, max = min) {
  if (typeof value !== "string" || value.length > Math.ceil(max / 3) * 4) invalid();
  const decoded = Buffer.from(value, "base64");
  if (decoded.length < min || decoded.length > max || decoded.toString("base64") !== value) invalid();
  return value;
}

function enrollment(value: unknown) {
  const data = object(value, ["publicKey", "keyId", "recovery"]);
  const recovery = object(data.recovery, ["iv", "ciphertext"]);
  let key;
  try { key = parseDevicePublicKey(data.publicKey); } catch { return invalid(); }
  if (key.keyId !== data.keyId) invalid();
  return {
    ...key,
    recovery: { iv: bytes(recovery.iv, 12), ciphertext: bytes(recovery.ciphertext, 1700, 2000) },
  };
}

export async function accessDevicePilot(db: Firestore, uid: string, input: unknown) {
  const action = (input as {action?: unknown} | null)?.action;
  if (action !== "status" && action !== "visit" && action !== "enroll" && action !== "page") invalid();
  const request = object(input, ["action", "householdId", "memberId",
    ...(action === "enroll" ? ["backup"] : action === "page" ? ["after", "keyId"] : [])]);
  const { householdId, memberId, after } = request;
  for (const part of [uid, householdId, memberId]) {
    if (typeof part !== "string" || !part.trim() || part.length > 256 || /[/\x00]/.test(part) || part === "." || part === "..") invalid();
  }
  if (typeof householdId !== "string" || typeof memberId !== "string") invalid();
  if (action === "page" && (typeof after !== "string" || (after && parseLocalDate(after).kind !== "success"))) invalid();

  const adapter = new FirebaseHouseholdCommandMembershipAdapter(db);
  const root = db.collection("households").doc(householdId);
  const backupRef = root.collection("devicePrivacy").doc("recovery");
  return db.runTransaction(async transaction => {
    const [config, house, binding, profile, claim] = await transaction.getAll(
      db.doc("operations/devicePrivacyPilot"), root, root.collection("memberships").doc(uid),
      root.collection("members").doc(memberId), adapter.claimReference(uid));
    const member = binding.data();
    const person = profile.data();
    const data = house.data();
    const actor = await adapter.resolveActor({ principalUid: uid, householdId }, { transaction, claim });
    const canAccess = (capabilities: readonly string[]) => capabilities.includes("household.read") &&
      ((action !== "enroll" && action !== "visit") || capabilities.includes("household.write"));
    if (!matchesDevicePilot(householdId, config.data(), data) || data?.householdId !== householdId ||
        actor.kind !== "active" || actor.actor.actingMemberId !== memberId ||
        !canAccess(actor.actor.capabilities) || !canAccess(memberCapabilities(member)) ||
        member?.lifecycleState !== "active" || member.status !== "active" || member.principalUid !== uid ||
        member.householdId !== householdId || member.memberId !== memberId ||
        person?.lifecycleState !== "active" || person.linkedPrincipalUid !== uid ||
        person.householdId !== householdId || person.memberId !== memberId) {
      throw new DeviceRequestError("permission-denied");
    }
    const registered = data.devicePilotKey;
    const keyId: string | null = registered?.keyId ?? null;
    if (action === "visit") return { action, householdId, keyId } as const;
    if (action === "page") {
      if (!keyId || request.keyId !== keyId) throw new DeviceRequestError("failed-precondition");
      const query = root.collection("deviceAssetClosings").orderBy("localDate").limit(10);
      const page = await transaction.get(after ? query.startAfter(after) : query);
      const rows = page.docs.map(doc => {
        const row = doc.data();
        if (doc.id !== row.localDate || parseLocalDate(doc.id).kind !== "success" ||
            row.keyId !== keyId || row.sealed?.keyId !== keyId || row.sealed.version !== 1) {
          throw new DeviceRequestError("failed-precondition");
        }
        try {
          return { localDate: doc.id, sealed: { version: 1, keyId, iv: bytes(row.sealed.iv, 12),
            wrappedKey: bytes(row.sealed.wrappedKey, 384), ciphertext: bytes(row.sealed.ciphertext, 17, 786432) } };
        } catch { throw new DeviceRequestError("failed-precondition"); }
      });
      return { action, rows } as const;
    }

    const stored = (await transaction.get(backupRef)).data();
    if (Boolean(registered) !== Boolean(stored) ||
        (stored && (stored.keyId !== keyId || registered.publicKey !== stored.publicKey))) {
      throw new DeviceRequestError("failed-precondition");
    }
    if (action === "status") return { action, backup: stored ? enrollment(stored) : null } as const;
    const backup = enrollment(request.backup);
    if (stored) {
      if (backup.keyId !== keyId || backup.recovery.iv !== stored.recovery.iv ||
          backup.recovery.ciphertext !== stored.recovery.ciphertext) throw new DeviceRequestError("already-exists");
    } else {
      transaction.create(backupRef, backup);
      transaction.update(root, {
        devicePilotKey: { keyId: backup.keyId, publicKey: backup.publicKey, registeredAt: FieldValue.serverTimestamp() },
      });
    }
    return { action, keyId: backup.keyId } as const;
  });
}
