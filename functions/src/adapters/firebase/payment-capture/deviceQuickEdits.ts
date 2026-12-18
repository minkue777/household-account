import type { DocumentData, DocumentReference, DocumentSnapshot, Transaction } from "firebase-admin/firestore";
import type { CaptureQuickEditSnapshot, CaptureSubmittedTransactionResult } from "../../../contexts/payment-capture/android-payment-ingestion/public";
import type { CategoryCatalogDocument } from "../categories/categoryCatalogDocument";
import { readPublicCategoryDisplay } from "../categories/firebaseCategoryReferenceReader";
import type { QuickEditGrant } from "../privacy/deviceCaptureFields";
import { readNativeQuickEdit } from "../privacy/nativeQuickEdit";
import { deterministicIds, hash } from "./captureLedgerIdentity";
import { quickEditCategories } from "./quickEditCategories";

const lifetime = 60_000;
type Edit = { approval: string; expiresAt: number };
export type NativeQuickEditResult = Extract<CaptureSubmittedTransactionResult, { kind: "created" }>;

export function quickEditAvailable(observedAt: string) {
  const age = Date.now() - Date.parse(observedAt);
  return age >= 0 && age <= lifetime;
}

export function nativeQuickEditResult(
  captureLineageId: string, snapshot: CaptureQuickEditSnapshot, categories: CategoryCatalogDocument["categories"],
): NativeQuickEditResult {
  return {
    kind: "created", transactionId: snapshot.transactionId, captureLineageId, editable: true, aggregateVersion: 1,
    quickEditSnapshot: { ...snapshot, nativeQuickEdit: true, categories: quickEditCategories(categories) ?? [] },
  };
}

// 최초 요청의 발신자·원문·게시 시각을 확인한 뒤에도 같은 토큰으로 열리는 미편집 거래만 반환합니다.
export async function replayNativeQuickEdit(
  tx: Transaction, root: DocumentReference, approval: string, publicKey: string,
  editor: Omit<QuickEditGrant, "transactionId">,
) {
  const { transactionId, captureLineageId } = deterministicIds(root.id, approval);
  const current = await readNativeQuickEdit(tx, root, { ...editor, transactionId }, publicKey);
  if (!current || !unchangedApproval(current, root.id, captureLineageId) ||
      current.creatorMemberId !== editor.memberId || current.transactionType !== "expense" ||
      current.originChannel !== "android-notification") return;
  const catalog = await readPublicCategoryDisplay(root.firestore, root.id, tx);
  if (!catalog) return;
  const { merchant, amountInWon, accountingDate, localTime, categoryId, memo } = current;
  return nativeQuickEditResult(captureLineageId, {
    transactionId, merchant, amountInWon, accountingDate, localTime, categoryId, memo, aggregateVersion: 1,
  }, catalog.categories);
}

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
  if (!quickEditAvailable(observedAt)) return "recorded";
  const expiresAt = Date.parse(observedAt) + lifetime;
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
