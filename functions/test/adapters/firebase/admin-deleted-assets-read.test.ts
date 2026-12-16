import type { Firestore } from "firebase-admin/firestore";
import { expect, it } from "vitest";
import { createAdminAccessRouter } from "../../../src/bootstrap/admin/adminAccess";
import { createAdminAssetAccessHandlers } from "../../../src/bootstrap/admin/handlers/adminAssetAccessHandlers";
import { verifiedSystemAdministrator } from "../../../src/bootstrap/verifiedSystemAdministrator";
import { InMemoryFirestore } from "../../support/in-memory-firestore";

it("관리자 삭제 자산 목록은 기존 상태값을 해석하고 가구와 복원 버전을 검증한다", async () => {
  const memory = new InMemoryFirestore();
  const router = createAdminAccessRouter({
    handlers: new Map(createAdminAssetAccessHandlers(memory as unknown as Firestore)),
  });
  const deletedAt = "2026-07-01T00:00:00.000Z";
  const asset = { householdId: "house", name: "적금", lifecycleState: " deleted ", aggregateVersion: 4, deletedAt };
  memory.seed("households/house/assets/saving", { ...asset, memo: "내부 메모" });
  memory.seed("households/house/assets/mismatch", { ...asset, householdId: "other" });
  memory.seed("households/other/assets/another", { ...asset, householdId: "other" });
  memory.seed("households/house/assets/active", { ...asset, lifecycleState: "active" });
  memory.seed("households/house/assets/purging", { ...asset, lifecycleState: "purging" });
  const result = await router.execute({
    principalUid: "admin", administrator: verifiedSystemAdministrator("admin", { systemAdmin: true }),
    requestedAt: "2026-09-01T00:00:00.000Z",
    request: { contractVersion: "admin-access.v1", operation: "list-deleted-assets", payload: { householdId: "house" },
      requestId: "list-assets", idempotencyKey: "list-assets" },
  });
  expect(result).toEqual({ kind: "success", requestId: "list-assets", data: { assets: [
    { assetId: "saving", name: "적금", lifecycleState: "deleted", aggregateVersion: 4, deletedAt },
  ] } });
});
