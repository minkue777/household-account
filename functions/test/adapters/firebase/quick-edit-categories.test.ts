import { randomBytes } from "node:crypto";
import type { Firestore } from "firebase-admin/firestore";
import { describe, expect, it, vi } from "vitest";
import { withQuickEditCategories } from "../../../src/adapters/firebase/payment-capture/quickEditCategories";
import { privacyFirestore } from "../../../src/adapters/firebase/privacy/householdPrivacy";
import { categoryCatalogDocument } from "../../support/category-catalog-document";
import { InMemoryFirestore } from "../../support/in-memory-firestore";

const home = "households/home";
const path = home + "/categoryCatalog/current";
const actor = { householdId: "home", principalId: "user", actingMemberId: "member", capabilities: ["paymentCapture:submit"] };
const created = {
  kind: "success", value: {
    observationId: "obs", completion: "terminal", transactionResult: {
      kind: "created", transactionId: "tx", editable: true, captureLineageId: "lineage", aggregateVersion: 1,
      quickEditSnapshot: {
        transactionId: "tx", merchant: "상점", amountInWon: 1000, accountingDate: "2026-12-17",
        localTime: "11:11", categoryId: "food", memo: "", aggregateVersion: 1,
      },
    },
  },
} as const;
const catalog = categoryCatalogDocument("home", [
  { categoryId: "food", name: "장보기", color: "#112233", budgetInWon: 45000, sortOrder: 3 },
  { categoryId: "old", state: "archived" },
  { categoryId: "out", name: "외식", sortOrder: 0 },
], { defaultCategoryId: "food" });

function setup() {
  const raw = new InMemoryFirestore();
  const key = randomBytes(32);
  const db = privacyFirestore(raw as unknown as Firestore, { unwrap: async () => key, wrap: async () => "wrapped" });
  raw.seed(home, { householdId: "home", lifecycleState: "active", encryptionVersion: 1, encryptedHouseholdKey: "wrapped" });
  raw.seed(home + "/memberships/user", {
    householdId: "home", memberId: "member", lifecycleState: "active", principalUid: "user",
  });
  return { raw, db, submit: () => withQuickEditCategories(db, actor, async () => created) };
}

describe("Android 승인 응답의 퀵에딧 카테고리", () => {
  it("보호된 원본에서 정렬한 활성 항목의 표시 정보만 보내고 재시도 시 완료 기록을 바꾸지 않는다", async () => {
    const { raw, db, submit } = setup();
    await db.doc(path).set(catalog);
    expect(raw.document(path)).not.toHaveProperty("categories");
    const result = await submit();
    if (result.kind !== "success" || result.value.transactionResult?.kind !== "created") throw new Error("승인 실패");
    expect(result.value.transactionResult.quickEditSnapshot?.categories).toEqual([
      { categoryId: "out", name: "외식", color: "#123456" },
      { categoryId: "food", name: "장보기", color: "#112233" },
    ]);
    await db.doc(path).set(categoryCatalogDocument("home", [{ categoryId: "food", name: "식비" }]));
    await expect(submit()).resolves.toMatchObject({
      value: { transactionResult: { quickEditSnapshot: { categories: [{ categoryId: "food", name: "식비" }] } } },
    });
    expect(created.value.transactionResult.quickEditSnapshot).not.toHaveProperty("categories");
  });

  it("소속 불일치, 보호 가구의 평문, 혼합 문서, 손상된 암호문은 전달하지 않는다", async () => {
    const { raw, db, submit } = setup();
    raw.seed(path, catalog);
    await expect(submit()).resolves.toBe(created);
    await db.doc(path).set(catalog);
    const stored = raw.document(path)!;
    raw.seed(path, { ...stored, categories: catalog.categories });
    await expect(submit()).resolves.toBe(created);
    raw.seed(path, { ...stored, privateFieldsV1: { categories: "invalid" } });
    await expect(submit()).resolves.toBe(created);
    raw.seed(path, stored);
    raw.seed(home + "/memberships/user", { householdId: "home", memberId: "other", lifecycleState: "active" });
    await expect(submit()).resolves.toBe(created);
  });

  it("선택 항목이 빠지거나 크기 제한을 넘으면 기존 응답을 유지하고 거절 시 목록을 보내지 않는다", async () => {
    const { db, submit } = setup();
    await db.doc(path).set(categoryCatalogDocument("home", [{ categoryId: "other" }]));
    await expect(submit()).resolves.toBe(created);
    await db.doc(path).set(categoryCatalogDocument("home", [{ categoryId: "food", name: "가".repeat(23000) }]));
    await expect(submit()).resolves.toBe(created);
    await db.doc(path).set(catalog);
    const denied = { kind: "Forbidden", code: "ACTOR_MISMATCH" } as const;
    await expect(withQuickEditCategories(db, actor, async () => denied)).resolves.toBe(denied);
  });

  it("카테고리 조회가 멈춰도 승인 완료 후 100ms 이내에 원래 결과를 반환한다", async () => {
    const { raw, submit } = setup();
    vi.useFakeTimers();
    try {
      vi.spyOn(raw, "getAll").mockImplementationOnce(() => new Promise<never>(() => {}));
      const result = submit();
      await vi.advanceTimersByTimeAsync(100);
      await expect(result).resolves.toBe(created);
    } finally {
      vi.useRealTimers();
    }
  });
});
