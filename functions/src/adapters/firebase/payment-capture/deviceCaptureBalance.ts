import type { Firestore, Transaction } from "firebase-admin/firestore";
import { branchEnvelope } from "../../../contexts/payment-capture/android-payment-ingestion/application/captureSubmissionApplication";
import type { CaptureSubmissionCommand } from "../../../contexts/payment-capture/android-payment-ingestion/public";
import { validateBalanceObservationEnvelope } from "../../../contexts/household-finance/local-currency/domain/policies/balanceObservationEnvelope";
import { saveNewerObservation } from "../../../contexts/household-finance/local-currency/application/localCurrencyBalanceApplication";
import { balanceObservationReceiptId, FirebaseLocalCurrencyBalanceStore } from "../local-currency/firebaseLocalCurrencyBalanceStore";
import { prepareFirstLocalCurrencySelection } from "../home-preferences/firebaseHomePreferenceAtomicStore";

/** 최초 잔액 또는 종전 커밋보다 확실히 늦은 관측만 키를 열지 않고 반영합니다. */
export async function prepareDeviceBalance(
  db: Firestore, tx: Transaction, message: CaptureSubmissionCommand,
): Promise<(() => Promise<void>) | undefined> {
  const { householdId, actingMemberId } = message.actor;
  if (!householdId || !actingMemberId) return;
  const observation = branchEnvelope(message, householdId, actingMemberId).balanceBranch?.observation;
  if (!observation) return;
  const valid = validateBalanceObservationEnvelope({ ...observation, hasRawPayload: false });
  if (valid.kind !== "valid") return;
  const root = db.collection("households").doc(householdId);
  const receiptId = balanceObservationReceiptId(householdId, observation.observationId);
  const [receipt, current] = await tx.getAll(root.collection("balanceObservationReceipts").doc(receiptId),
    root.collection("localCurrencyBalances").doc(valid.localCurrencyType), {
      fieldMask: ["householdId", "balanceId", "localCurrencyType", "balanceVersion", "observationBoundVersion", "updatedAt"],
    });
  if (receipt.exists) return;
  const prior = current.data();
  // 관측 시각과 잔액은 암호화합니다. 순서가 불명확하면 기기에서 시각과 관측 ID를 모두 비교합니다.
  if (prior && (prior.householdId !== householdId || prior.localCurrencyType !== valid.localCurrencyType ||
      !prior.balanceId || !Number.isSafeInteger(prior.balanceVersion) || prior.balanceVersion <= 0 ||
      prior.observationBoundVersion !== prior.balanceVersion ||
      !(Date.parse(observation.observedAt) > prior.updatedAt?.toMillis?.()))) return;
  const selectHome = await prepareFirstLocalCurrencySelection(db, tx, householdId, valid.localCurrencyType, observation.observedAt);
  const adapter = new FirebaseLocalCurrencyBalanceStore(db).forTransaction(tx, householdId, {
    readMillis: current.readTime?.toMillis(), selectHome,
  });
  return async () => {
    await saveNewerObservation(adapter, {
      householdId, localCurrencyType: valid.localCurrencyType, observationId: observation.observationId,
      balanceInWon: observation.balanceInWon, observedAt: observation.observedAt,
    }, prior ? {
      householdId, localCurrencyType: valid.localCurrencyType, balanceId: prior.balanceId, balanceVersion: prior.balanceVersion,
    } : null, new Date().toISOString());
  };
}
