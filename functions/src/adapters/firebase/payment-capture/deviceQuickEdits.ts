import type { DocumentData, DocumentReference, DocumentSnapshot, Transaction } from "firebase-admin/firestore";
import { deterministicIds, hash } from "./captureLedgerIdentity";

const lifetime = 60_000;
type Edit = { approval: string; expiresAt: number };

// captures 신호는 가족 공용입니다. 편집 대상은 서버만 읽는 발신자별 문서로 분리합니다.
export function quickEditRef(root: DocumentReference, uid: string, memberId: string, generation: string) {
  return root.collection("deviceSignals").doc(hash(JSON.stringify([uid, memberId, generation])));
}

function recent(snapshot: DocumentSnapshot): Edit[] {
  const now = Date.now();
  const edits = snapshot.data()?.edits;
  return Array.isArray(edits) ? edits.filter(edit => /^[a-f0-9]{64}$/.test(edit?.approval) &&
    Number.isFinite(edit.expiresAt) && edit.expiresAt >= now && edit.expiresAt <= now + lifetime) : [];
}

export function queueQuickEdit(tx: Transaction, snapshot: DocumentSnapshot, approval: string, observedAt: string) {
  const expiresAt = Date.parse(observedAt) + lifetime;
  const now = Date.now();
  if (!(expiresAt >= now && expiresAt <= now + lifetime)) return "recorded";
  const edits = [...recent(snapshot), { approval, expiresAt }].sort((a, b) => a.expiresAt - b.expiresAt).slice(-100);
  tx.set(snapshot.ref, { edits });
  return "queued";
}

export const approvalFields = ["householdId", "captureLineageId", "aggregateVersion", "lifecycleState", "deletedAt"];

export function unchangedApproval(current: DocumentData | undefined, householdId: string, lineageId: string) {
  return current?.householdId === householdId && current.captureLineageId === lineageId &&
    current.aggregateVersion === 1 && current.lifecycleState === "active" && current.deletedAt == null;
}

// 한 번의 수신 조회로 처리합니다. 이미 편집·삭제된 거래는 건너뛰며 금액·가맹점은 읽지 않습니다.
export async function takeQuickEdits(tx: Transaction, root: DocumentReference, pending: DocumentSnapshot, memberId: string) {
  if (!pending.exists) return [];
  const ids = recent(pending).map(edit => deterministicIds(root.id, edit.approval));
  const entries = ids.length ? await tx.getAll(
    ...ids.map(item => root.collection("ledgerTransactions").doc(item.transactionId)),
    { fieldMask: [...approvalFields, "creatorMemberId"] },
  ) : [];
  tx.delete(pending.ref);
  return entries.flatMap((entry, index) => {
    const data = entry.data();
    return data?.creatorMemberId === memberId && unchangedApproval(data, root.id, ids[index].captureLineageId)
      ? [entry.id] : [];
  });
}
