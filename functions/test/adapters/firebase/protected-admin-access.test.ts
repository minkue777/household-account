import type { Firestore } from "firebase-admin/firestore";
import { describe, expect, it, vi } from "vitest";
import { memberOwnerProfileId } from "../../../src/adapters/firebase/access/firebaseAccessPersistence";
import { FirebaseLegacyMembershipStore } from "../../../src/adapters/firebase/access/firebaseLegacyMembershipStore";
import { resolveFirebaseSignedInUser } from "../../../src/adapters/firebase/access/firebaseSignedInUserResolver";
import { privacyFirestore } from "../../../src/adapters/firebase/privacy/householdPrivacy";
import { createAdminAccessRouter, type AdminAccessOperation } from "../../../src/bootstrap/admin/adminAccess";
import { createFirebaseAdminAccessHandlers } from "../../../src/bootstrap/admin/firebaseAdminAccessHandlers";
import { verifiedSystemAdministrator } from "../../../src/bootstrap/verifiedSystemAdministrator";
import { createLegacyMembershipApplication } from "../../../src/contexts/access/legacy-membership/application/legacyMembershipApplication";
import { InMemoryFirestore } from "../../support/in-memory-firestore";

const now = "2026-09-07T12:00:00.000Z";
const householdId = "private";
const principalUid = "signed-in";
const memberId = "member";

function fixture() {
  const raw = new InMemoryFirestore();
  const unwrap = vi.fn(async () => Buffer.alloc(32));
  const db = privacyFirestore(raw as unknown as Firestore, { wrap: async () => "wrapped", unwrap });
  const path = `households/${householdId}`;
  const identity = { principalUid, memberId, householdId, lifecycleState: "active", aggregateVersion: 1 };
  raw.seed(path, {
    name: "가구명", encryptionVersion: 1, encryptedHouseholdKey: "wrapped", legacyShareKey: "old-key",
    lifecycleState: "active", aggregateVersion: 1, createdAt: now,
  });
  raw.seed(`${path}/members/${memberId}`, { ...identity, linkedPrincipalUid: principalUid, displayName: "private-name" });
  raw.seed(`${path}/memberships/${principalUid}`, { ...identity, status: "active" });
  raw.seed(`users/${principalUid}/householdMembershipViews/${householdId}`, identity);
  raw.seed("operations/runtime/memberAccessStats/stats", {
    householdId, memberId, totalAccessCount: 4, dailyAccessCounts: { "2026-09-07": 2 },
  });
  const router = createAdminAccessRouter({ handlers: createFirebaseAdminAccessHandlers(db) });
  const execute = (operation: AdminAccessOperation, payload: Record<string, unknown> = {}) => router.execute({
    principalUid: "admin", administrator: verifiedSystemAdministrator("admin", { systemAdmin: true }),
    requestedAt: now, request: {
      contractVersion: "admin-access.v1", operation, payload, requestId: operation, idempotencyKey: operation,
    },
  });
  return { db, raw, execute, unwrap, path };
}

describe("보호 가구 관리자 권한", () => {
  it("가구명과 합계만 반환하고 키 조회·가구원 변경·금융 상세·삭제된 자산 복구를 막는다", async () => {
    const { execute, raw, unwrap } = fixture();
    const overview = await execute("get-dashboard-overview");
    expect(overview).toMatchObject({ kind: "success", data: {
      summary: { activeHouseholds: 1, activeMembers: 1, totalAccessCount: 4, todayAccessCount: 2 },
      households: [{ name: "가구명", members: [], memberCount: 1 }],
    } });
    expect(JSON.stringify(overview)).not.toContain("private-name");
    const list = await execute("list-households");
    expect(list).toMatchObject({ kind: "success", data: { items: [{ householdId, name: "가구명" }] } });
    expect(JSON.stringify(list)).not.toContain("legacyShareKey");
    const requests: [AdminAccessOperation, Record<string, unknown>][] = [
      ["get-legacy-share-key", { householdId }],
      ["list-household-members", { householdId }],
      ["remove-household-member", { householdId, memberId, expectedVersion: 1, reason: "remove" }],
      ["restore-household-member", { householdId, memberId, expectedVersion: 1 }],
      ["list-deleted-assets", { householdId }],
      ["restore-deleted-asset", { householdId, assetId: "a", expectedVersion: 1, auditReason: "restore" }],
    ];
    for (const [operation, payload] of requests) {
      await expect(execute(operation, payload)).resolves.toMatchObject({ kind: "error", code: "FORBIDDEN" });
    }
    expect(unwrap).not.toHaveBeenCalled();
    expect(raw.paths("commandReceipts/")).toEqual([]);
  });

  it("가구 삭제와 복구 시 보호 설정과 원래 키를 보존한다", async () => {
    const { execute, raw, path } = fixture();
    const deleted = await execute("delete-household", { householdId, confirmed: true, expectedVersion: 1 });
    expect(deleted).toMatchObject({ kind: "success", data: { lifecycleState: "deleted" } });
    expect(JSON.stringify(deleted)).not.toContain("legacyShareKey");
    await expect(execute("restore-household", { householdId, reason: "복구", expectedVersion: 2 }))
      .resolves.toMatchObject({ kind: "success", data: { lifecycleState: "active" } });
    expect(raw.document(path)).toMatchObject({ encryptionVersion: 1, encryptedHouseholdKey: "wrapped", legacyShareKey: "old-key" });
  });

  it("이미 연결된 멤버 로그인은 유지하고 가구 ID와 과거 멤버 ID만 이용한 신규 연결을 차단한다", async () => {
    const { db, raw, path } = fixture();
    await expect(resolveFirebaseSignedInUser(db, principalUid)).resolves.toMatchObject({
      kind: "membership-found", membership: { householdId, memberId },
    });
    raw.seed(`${path}/members/legacy`, { displayName: "이전", lifecycleState: "active" });
    const application = createLegacyMembershipApplication({
      store: new FirebaseLegacyMembershipStore(db, {
        principalUid: "outside", householdKey: householdId, memberId: "legacy", requestedAt: now,
        idempotencyKey: "claim", commandId: "claim", payloadFingerprint: "claim",
      }),
      profileIds: { profileIdForMember: memberOwnerProfileId },
    });
    await expect(application.claimLegacySession({
      principalUid: "outside", userConfirmed: true, idempotencyKey: "claim",
      candidate: { householdKey: householdId, currentMemberId: "legacy" },
    })).resolves.toEqual({ kind: "first-visit-required" });
    expect(raw.has(`${path}/memberships/outside`)).toBe(false);
  });
});
