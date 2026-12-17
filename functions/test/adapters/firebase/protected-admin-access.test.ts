import type { Firestore } from "firebase-admin/firestore";
import { describe, expect, it, vi } from "vitest";
import { memberOwnerProfileId, principalClaimId } from "../../../src/adapters/firebase/access/firebaseAccessPersistence";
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

function fixture(adminUid = "admin") {
  const raw = new InMemoryFirestore();
  const unwrap = vi.fn(async () => Buffer.alloc(32));
  const db = privacyFirestore(raw as unknown as Firestore, { wrap: async () => "wrapped", unwrap });
  const path = `households/${householdId}`;
  const identity = { principalUid, memberId, householdId, lifecycleState: "active", aggregateVersion: 1, capabilities: ["household.read"] };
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
    principalUid: adminUid, administrator: verifiedSystemAdministrator(adminUid, { systemAdmin: true }),
    requestedAt: now, request: {
      contractVersion: "admin-access.v1", operation, payload, requestId: operation, idempotencyKey: operation,
    },
  });
  return { db, raw, execute, unwrap, path, identity };
}

describe("보호 가구 관리자 권한", () => {
  it.each([true, false])("관리자가 실제 가입한 가구에서만 활성 사용자의 접속 요약과 최신 앱 버전을 표시한다 (claim=%s)", async hasClaim => {
    const { raw, execute, unwrap, path, identity } = fixture(principalUid);
    if (hasClaim) raw.seed(`principalMembershipClaims/${principalClaimId(principalUid)}`, identity);
    raw.seed(`${path}/members/second`, { displayName: "두 번째", lifecycleState: "active", linkedPrincipalUid: "uid-2" });
    raw.seed(`${path}/members/old`, { displayName: "탈퇴자", lifecycleState: "removed", linkedPrincipalUid: "uid-3" });
    raw.seed("operations/runtime/memberAccessStats/other", {
      householdId, memberId: "second", totalAccessCount: 6, dailyAccessCounts: { "2026-09-07": 1 }, lastAccessAt: now,
    });
    for (const [version, day] of [["2.1.0", "06"], ["2.1.5", "07"]]) {
      raw.seed("notificationEndpoints/" + version, {
        householdId, memberId: "second", platform: "android", status: "active", deviceInfo: { appVersion: version },
        lastConfirmedAt: `2026-09-${day}T00:00:00Z`, fid: "secret-device",
      });
    }
    raw.seed("households/other", { name: "다른 가구", encryptionVersion: 1 });
    raw.seed("households/other/members/second", { displayName: "타인", linkedPrincipalUid: "outside" });
    raw.seed("operations/runtime/memberAccessStats/external", {
      householdId: "other", memberId: "second", totalAccessCount: 9, dailyAccessCounts: { "2026-09-07": 5 },
    });
    const overview = await execute("get-dashboard-overview");
    expect(overview).toMatchObject({ kind: "success", data: {
      summary: { totalAccessCount: 19, todayAccessCount: 8 },
      dailyAccess: expect.arrayContaining([{ date: "2026-09-07", count: 8 }]),
      households: [
        { name: "가구명", protectedHome: true, totalAccessCount: 10, todayAccessCount: 3, members: expect.arrayContaining([
          expect.objectContaining({ displayName: "private-name", totalAccessCount: 4, todayAccessCount: 2 }),
          expect.objectContaining({ displayName: "두 번째", totalAccessCount: 6, todayAccessCount: 1, lastAccessAt: now,
            dailyAccess: [], androidAppVersions: [{ version: "2.1.5", lastConfirmedAt: "2026-09-07T00:00:00.000Z" }] }),
        ]) },
        { name: "다른 가구", protectedHome: true, totalAccessCount: 9, todayAccessCount: 5, members: [] },
      ],
    } });
    expect(JSON.stringify(overview)).not.toMatch(/타인|탈퇴자|secret-device|uid-2|old-key|wrapped|2\.1\.0/);
    for (const op of ["list-household-members", "get-legacy-share-key", "list-deleted-assets"] as const) {
      await expect(execute(op, { householdId })).resolves.toMatchObject({ kind: "error", code: "FORBIDDEN" });
    }
    expect(unwrap).not.toHaveBeenCalled();
  });

  it.each(["membership", "member", "claim", "deleted", "read", "failure"])("소속 확인 실패 시 가구 접속 합계만 유지한다 (%s)", async cause => {
    const { raw, path, execute, identity } = fixture(principalUid);
    const binding = `${path}/memberships/${principalUid}`;
    if (cause === "membership") raw.seed(binding, { ...identity, status: "removed" });
    if (cause === "member") raw.seed(`${path}/members/${memberId}`, { ...identity, displayName: "private-name", linkedPrincipalUid: "elsewhere" });
    if (cause === "claim") raw.seed(`principalMembershipClaims/${principalClaimId(principalUid)}`, { ...identity, householdId: "other" });
    if (cause === "deleted") raw.seed(path, { ...raw.document(path), lifecycleState: "deleted" });
    if (cause === "read") raw.seed(binding, { ...identity, status: "active", capabilities: ["household.write"] });
    if (cause === "failure") vi.spyOn(raw, "getAll").mockRejectedValueOnce(new Error("unavailable"));
    await expect(execute("get-dashboard-overview")).resolves.toMatchObject({ kind: "success", data: {
      households: [{ name: "가구명", totalAccessCount: 4, todayAccessCount: 2, members: [] }],
    } });
  });

  it("가구명과 합계만 반환하고 키 조회·가구원 변경·금융 상세·삭제된 자산 복구를 막는다", async () => {
    const { execute, raw, unwrap } = fixture();
    const overview = await execute("get-dashboard-overview");
    expect(overview).toMatchObject({ kind: "success", data: {
      summary: { activeHouseholds: 1, activeMembers: 1, totalAccessCount: 4, todayAccessCount: 2 },
      households: [{
        name: "가구명", protectedHome: true, members: [], memberCount: 1, todayAccessCount: 2, totalAccessCount: 4,
      }],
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
