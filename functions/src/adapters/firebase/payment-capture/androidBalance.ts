import { Timestamp, type Firestore } from "firebase-admin/firestore";
import type { CaptureApprovalActor } from "../../../contexts/payment-capture/android-payment-ingestion/application/ports/in/captureAuthorizationInputPort";
import { enableAndroidBalanceWrite } from "../privacy/deviceCaptureFields";
import { usesDeviceKey } from "../privacy/deviceOnly";
import { matchesDevicePilot } from "../privacy/devicePilot";
import { requireCaptureMember, validCaptureId } from "./deviceCapture";
import { FirebaseCaptureMembershipResolver } from "./firebaseCaptureMembershipResolver";

/** 알림 시각만 비교합니다. 원장이나 이전 잔액을 열 필요가 없습니다. */
export async function saveAndroidBalance(
  db: Firestore, actor: CaptureApprovalActor, observationId: string, postedAt: string, balanceInWon: number,
) {
  const { householdId, principalId, actingMemberId, membershipGeneration } = actor;
  if (!householdId || !usesDeviceKey(householdId) || !actingMemberId || !membershipGeneration) return;
  const time = Date.parse(postedAt);
  if (!Number.isFinite(time) || time > Date.now() + 5 * 60_000) return;
  const resolver = new FirebaseCaptureMembershipResolver(db);
  const root = db.collection("households").doc(householdId);
  await db.runTransaction(async tx => {
    const [house, config, claim, membership, member] = await tx.getAll(
      root, db.doc("operations/devicePrivacyPilot"), resolver.claimReference(principalId),
      root.collection("memberships").doc(principalId), root.collection("members").doc(actingMemberId),
    );
    const data = house.data();
    const route = data?.androidBalance;
    const viewer = route?.viewerMemberId;
    if (data?.householdId !== householdId || route?.sourceMemberId !== actingMemberId ||
        typeof viewer !== "string" || !validCaptureId(viewer)) return;
    const policy = config.data();
    if (!matchesDevicePilot(householdId, policy, data) || policy?.inboxReady !== true || !policy.inboxPublicKey) return;
    const current = await resolver.resolve(principalId, undefined, { transaction: tx, claim });
    if (current.kind !== "active" || current.householdId !== householdId || current.memberId !== actingMemberId ||
        current.membershipGeneration !== membershipGeneration) return;
    requireCaptureMember(householdId, principalId, actingMemberId, membership.data(), member.data());

    const ref = root.collection("localCurrencyBalances").doc("android-" + viewer);
    const [previous, recipient] = await tx.getAll(ref, root.collection("members").doc(viewer),
      { fieldMask: ["updatedAt", "lastObservationId", "householdId", "memberId", "lifecycleState", "deletedAt", "removedAt"] });
    const target = recipient.data();
    if (target?.householdId !== householdId || target.memberId !== viewer || target.lifecycleState !== "active" ||
        target.deletedAt != null || target.removedAt != null) return;
    const last = previous.data();
    const at = last?.updatedAt;
    const lastTime = at instanceof Date ? at.getTime() : at?.toMillis();
    if (last && (last.lastObservationId === observationId || lastTime >= time)) return;
    enableAndroidBalanceWrite(tx, householdId, policy.inboxPublicKey, viewer);
    tx.set(ref, { householdId, updatedAt: Timestamp.fromMillis(time), lastObservationId: observationId, balanceInWon });
  });
}
