import type { DocumentData, DocumentReference, Firestore, Transaction } from "firebase-admin/firestore";
import { Timestamp } from "firebase-admin/firestore";
import type { HouseholdCommandActor, HouseholdCommandEnvelope, HouseholdCommandResult } from "../../../bootstrap/commands/householdCommand";
import { membershipGeneration, sha256 } from "../access/firebaseAccessPersistence";
import { FirebaseHouseholdCommandMembershipAdapter } from "../commands/firebaseHouseholdCommandInfrastructure";
import { type QuickEditGrant } from "./deviceCaptureFields";
import { isKmsAccount, usesDeviceKey } from "./deviceOnly";
import { matchesDevicePilot } from "./devicePilot";
import { checkDeviceMember, DeviceRequestError } from "./devicePilotAccess";
import { withDeviceFields } from "./deviceWork";
import { openQuickEditFields, sealCaptureFields } from "./fieldCipher";

const unavailable = "NATIVE_QUICK_EDIT_UNAVAILABLE";
const lifetime = 72 * 60 * 60 * 1000; // Android 명령 대기열과 동일합니다.
const commands = new Set([
  "ledger.update-transaction.v1", "ledger.delete-transaction.v1",
  "ledger.split-transaction.v1", "ledger.request-notification.v1",
]);
// 가구 키나 다른 거래에 접근하지 않고 본인 승인과 그 명령의 영수증만 엽니다.
function editFields(householdId: string, grant: QuickEditGrant, publicKey: string, command?: HouseholdCommandEnvelope) {
  const source = `households/${householdId}/ledgerTransactions/${grant.transactionId}`;
  const split = command?.command === "ledger.split-transaction.v1";
  const domain = split ? "household-finance-ledger-item-split" : "household-finance-ledger";
  const domainReceipt = command && `commandReceipts/${domain}/receipts/${sha256(householdId + "\0" + command.commandId)}`;
  const commandReceipt = command && `commandReceipts/household-command/receipts/${sha256(grant.uid + "\0" + command.idempotencyKey)}`;
  let verified = false;
  return {
    domainReceipt,
    get verified() { return verified; },
    subject: { householdId, uid: grant.uid, memberId: grant.memberId },
    publicClassificationReady: true,
    async read(path: string, fields: DocumentData) {
      if (path !== source && path !== domainReceipt && path !== commandReceipt) throw new Error(unavailable);
      const values = openQuickEditFields(publicKey, grant, householdId, path, fields);
      if (path === source && values.originChannel === "android-notification") verified = true;
      return values;
    },
    async write(path: string, values: DocumentData) {
      if (!verified || !command) throw new Error(unavailable);
      if (split && path.startsWith(source + ":item:")) {
        return sealCaptureFields(publicKey, householdId, path, values);
      }
      if (path !== source && path !== domainReceipt && path !== commandReceipt) throw new Error(unavailable);
      return sealCaptureFields(publicKey, householdId, path, values, grant);
    },
  };
}

// 최초 응답을 잃은 기기만 동일한 난수로 미변경 승인을 다시 받을 수 있습니다.
export async function readNativeQuickEdit(tx: Transaction, root: DocumentReference, grant: QuickEditGrant, publicKey: string) {
  try {
    const session = editFields(root.id, grant, publicKey);
    const row = await withDeviceFields(session, async () =>
      (await tx.get(root.collection("ledgerTransactions").doc(grant.transactionId))).data());
    return session.verified ? row : undefined;
  } catch (error) {
    if (error instanceof Error && error.message === unavailable) return undefined;
    throw error;
  }
}

export async function runNativeQuickEdit(
  db: Firestore, actor: HouseholdCommandActor, command: HouseholdCommandEnvelope, proof: unknown,
  execute: () => Promise<HouseholdCommandResult>,
): Promise<HouseholdCommandResult> {
  const { householdId, actingMemberId: memberId, principalUid: uid, membershipGeneration: generation } = actor;
  const reject = (domainCode = unavailable): HouseholdCommandResult => ({
    kind: "error", commandId: command.commandId, code: "COMMAND_FAILED", retryable: false, details: { domainCode },
  });
  if (!generation || !usesDeviceKey(householdId) || isKmsAccount(householdId, uid, memberId) ||
      !commands.has(command.command) || !command.commandId.startsWith("android:") ||
      !proof || typeof proof !== "object" || Array.isArray(proof) || Object.keys(proof).length !== 3) return reject();
  const { transactionId, token, memberId: requestedMember } = proof as Record<string, unknown>;
  if (requestedMember !== memberId || typeof transactionId !== "string" || !/^capture-[a-f0-9]{48}$/.test(transactionId) ||
      typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token) || command.payload.transactionId !== transactionId ||
      command.payload.expectedVersion !== 1 || command.payload.rememberForNextTime !== undefined) return reject();

  const grant = { uid, memberId, membershipGeneration: generation, transactionId, token };
  const root = db.collection("households").doc(householdId);
  const adapter = new FirebaseHouseholdCommandMembershipAdapter(db);
  try {
    const session = await db.runTransaction(async tx => {
      const [config, house, binding, profile, claim] = await tx.getAll(
        db.doc("operations/devicePrivacyPilot"), root, root.collection("memberships").doc(uid),
        root.collection("members").doc(memberId), adapter.claimReference(uid));
      const policy = config.data();
      if (!matchesDevicePilot(householdId, policy, house.data()) || house.get("householdId") !== householdId ||
          policy?.inboxReady !== true || policy.publicClassificationReady !== true ||
          typeof policy.inboxPublicKey !== "string" || membershipGeneration(claim).membershipGeneration !== generation) return;
      await checkDeviceMember(adapter, tx, householdId, uid, memberId, "nativeQuickEdit", binding, profile, claim);
      const fields = editFields(householdId, grant, policy.inboxPublicKey, command);
      // 생성 경로를 한 필드로 먼저 증명합니다. 저장 후 응답을 잃은 경우 기존 영수증 조회도 허용합니다.
      const [record] = await withDeviceFields(fields, () =>
        tx.getAll(root.collection("ledgerTransactions").doc(transactionId),
          { fieldMask: ["householdId", "originChannel", "creatorMemberId", "createdAt", "transactionType", "aggregateVersion"] }));
      const data = record.data();
      if (!fields.verified || data?.householdId !== householdId || data.creatorMemberId !== memberId || data.transactionType !== "expense" ||
          data.originChannel !== "android-notification" || !(data.createdAt instanceof Timestamp) ||
          data.createdAt.toMillis() + lifetime < Date.now()) return;
      if (data.aggregateVersion !== 1 && fields.domainReceipt) {
        const [prior] = await tx.getAll(db.doc(fields.domainReceipt), { fieldMask: ["householdId", "status"] });
        if (prior.get("householdId") !== householdId || prior.get("status") !== "completed") return "conflict";
      }
      return fields;
    }, { readOnly: true });
    if (!session) return reject();
    if (session === "conflict") return reject("VERSION_MISMATCH");
    return await withDeviceFields(session, execute);
  } catch (error) {
    if (error instanceof DeviceRequestError || (error instanceof Error && error.message === unavailable)) return reject();
    throw error;
  }
}
