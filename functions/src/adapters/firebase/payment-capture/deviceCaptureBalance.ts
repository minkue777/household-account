import { createHash } from "node:crypto";
import { Timestamp, type Firestore } from "firebase-admin/firestore";
import { branchEnvelope } from "../../../contexts/payment-capture/android-payment-ingestion/application/captureSubmissionApplication";
import type { CaptureSubmissionCommand } from "../../../contexts/payment-capture/android-payment-ingestion/public";
import { validateBalanceObservationEnvelope } from "../../../contexts/household-finance/local-currency/domain/policies/balanceObservationEnvelope";
import { saveNewerObservation } from "../../../contexts/household-finance/local-currency/application/localCurrencyBalanceApplication";
import { FirebaseLocalCurrencyBalanceStore } from "../local-currency/firebaseLocalCurrencyBalanceStore";
import { enableCaptureWrites } from "../privacy/deviceCaptureFields";
import { deviceCaptureMessageId } from "./deviceCaptureInbox";
import { DeviceReplayAccess } from "./deviceCaptureReplay";
import { FirebaseCaptureMembershipResolver } from "./firebaseCaptureMembershipResolver";

/** 최초 잔액 또는 종전 커밋보다 확실히 늦은 관측만 키를 열지 않고 반영합니다. */
export async function tryRecordDeviceBalance(
  db: Firestore, message: CaptureSubmissionCommand, messageId: string, awaitingNotification: boolean,
) {
  const { householdId, principalId, actingMemberId } = message.actor;
  if (!householdId || !actingMemberId || messageId !== deviceCaptureMessageId(message)) return;
  const observation = branchEnvelope(message, householdId, actingMemberId).balanceBranch?.observation;
  if (!observation) return;
  const valid = validateBalanceObservationEnvelope({ ...observation, hasRawPayload: false });
  if (valid.kind !== "valid") return;
  const root = db.collection("households").doc(householdId);
  const target = root.collection("deviceCaptureInbox").doc(messageId);
  const receiptId = createHash("sha256").update(householdId + "\u0000" + observation.observationId).digest("hex");
  return db.runTransaction(async tx => {
    const [row, config] = await tx.getAll(target, db.doc("operations/devicePrivacyPilot"));
    const settings = config.data();
    const generation = row.data()?.membershipGeneration;
    if (settings?.publicClassificationReady !== true || row.data()?.status !== "stored" || !generation) return;
    const access = new DeviceReplayAccess(db, new FirebaseCaptureMembershipResolver(db), {
      principalUid: principalId, householdId, actingMemberId, membershipGeneration: generation,
    }, { ...message.actor, membershipGeneration: generation }, target, { messageId, payload: JSON.stringify(message) });
    if (await access.check(tx) !== "stored") return;
    const [receipt, current] = await tx.getAll(root.collection("balanceObservationReceipts").doc(receiptId),
      root.collection("localCurrencyBalances").doc(valid.localCurrencyType), {
        fieldMask: ["householdId", "balanceId", "localCurrencyType", "balanceVersion", "observationBoundVersion", "updatedAt"],
      });
    if (receipt.exists) return;
    const prior = current.data();
    // 관측 시각과 잔액은 암호화합니다. 순서가 불명확하면 원래 기기 처리가 시각과 관측 ID를 모두 비교합니다.
    if (prior && (prior.householdId !== householdId || prior.localCurrencyType !== valid.localCurrencyType ||
        !prior.balanceId || !Number.isSafeInteger(prior.balanceVersion) || prior.balanceVersion <= 0 ||
        prior.observationBoundVersion !== prior.balanceVersion ||
        !(Date.parse(observation.observedAt) > prior.updatedAt?.toMillis?.()))) return;
    enableCaptureWrites(tx, householdId, settings.inboxPublicKey);
    const adapter = new FirebaseLocalCurrencyBalanceStore(db).forTransaction(tx, householdId, current.readTime?.toMillis());
    await saveNewerObservation(adapter, {
      householdId, localCurrencyType: valid.localCurrencyType, observationId: observation.observationId,
      balanceInWon: observation.balanceInWon, observedAt: observation.observedAt,
    }, prior ? {
      householdId, localCurrencyType: valid.localCurrencyType, balanceId: prior.balanceId, balanceVersion: prior.balanceVersion,
    } : null, new Date().toISOString());
    if (row.data()?.directQuickEdit === true && !awaitingNotification) {
      tx.update(target, { status: "applied", appliedAt: Timestamp.now() });
    }
    return true;
  });
}
