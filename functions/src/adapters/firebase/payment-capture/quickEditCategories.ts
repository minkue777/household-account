import type { Firestore } from "firebase-admin/firestore";
import type { CaptureApprovalActor } from "../../../contexts/payment-capture/android-payment-ingestion/application/ports/in/captureAuthorizationInputPort";
import type { CaptureSubmissionOutcome, QuickEditCategory } from "../../../contexts/payment-capture/android-payment-ingestion/application/ports/in/captureSubmissionInputPort";
import { readCategoryCatalogDocument, type CategoryCatalogDocument } from "../categories/categoryCatalogDocument";
import { readMemberCategoryCatalog } from "../privacy/householdPrivacy";

async function readQuickEditCategories(db: Firestore, actor: CaptureApprovalActor) {
  const { householdId, actingMemberId, principalId } = actor;
  if (!householdId || !actingMemberId) return;
  const data = await readMemberCategoryCatalog(db, householdId, principalId, actingMemberId);
  if (!data) return;
  return quickEditCategories(readCategoryCatalogDocument(data, householdId).categories);
}

export function quickEditCategories(categories: CategoryCatalogDocument["categories"]) {
  const visible = categories.filter(row => row.state === "active")
    .sort((a, b) => a.sortOrder - b.sortOrder || (a.categoryId === b.categoryId ? 0 : a.categoryId < b.categoryId ? -1 : 1))
    .map(({ categoryId, name, color }) => ({ categoryId, name, color }));
  return Buffer.byteLength(JSON.stringify(visible)) <= 64 * 1024 ? visible : undefined;
}

/** 결제 처리 중 준비된 표시 정보만 응답에 덧붙입니다. 완료 기록이나 원장에는 쓰지 않습니다. */
export async function withQuickEditCategories(
  db: Firestore, actor: CaptureApprovalActor, submit: () => Promise<CaptureSubmissionOutcome>,
): Promise<CaptureSubmissionOutcome> {
  const lookup = readQuickEditCategories(db, actor).catch(() => undefined);
  const outcome = await submit();
  if (outcome.kind !== "success") return outcome;
  const transaction = outcome.value.transactionResult;
  if (transaction?.kind !== "created" || !transaction.quickEditSnapshot) return outcome;
  const snapshot = transaction.quickEditSnapshot;

  // 조회 장애 때문에 결제 응답을 지연시키거나 재시도하지 않습니다.
  const categories = await new Promise<QuickEditCategory[] | undefined>(resolve => {
    const timer = setTimeout(() => resolve(undefined), 100);
    void lookup.then(rows => {
      clearTimeout(timer);
      resolve(rows);
    });
  });
  if (!categories?.some(category => category.categoryId === snapshot.categoryId)) return outcome;
  return { kind: "success", value: {
    ...outcome.value, transactionResult: { ...transaction, quickEditSnapshot: { ...snapshot, categories } },
  } };
}
